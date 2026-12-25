import type { Album, AlbumDetail, AlbumPage, Artist, ArtistDetail, ArtistPage, Playlist, PlaylistCategory, PlaylistDetail, PlaylistPage, SearchSuggest, ToplistGroup, Track, TrackLyrics, TrackPage, TrackUrl, UserProfile } from 'aduoer-wow-sdk';
import { mapAlbum, mapAlbumDetail, mapArtist, mapArtistDetail, mapPlaylist, mapSearchSuggest, mapTrack, mapTrackLyrics, mapTrackUrl, mapUserDetail } from '../mappers/qq';
import { MusicClientBase } from './MusicClientBase';
import { NotFoundError, UnplayableError, UpstreamError } from '../errors';
import { getQQPlaylistCategoryEntries, getQQPlaylistCategoryMap } from '../playlistCategories';
import { resolveTrackUrlWithFallback } from '../trackUrl';

/** 歌单详情每次向上游请求的原始位置窗口大小。 */
const QQ_PLAYLIST_WINDOW = 1000;

export function normalizeQQCredentials(cookie: string = ''): { uin: string; qm_keyst: string } {
  const getCookie = (name: string): string => {
    if (!cookie || !name) return '';
    const match = cookie
      .split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith(`${name}=`));
    return match ? match.split('=').slice(1).join('=') : '';
  };

  const uin = getCookie('uin').replace(/^o/, '');
  const qmKeyst = getCookie('qm_keyst');
  return { uin, qm_keyst: qmKeyst };
}

export class QQClient extends MusicClientBase {
  private readonly uin: string;
  private readonly qm_keyst: string;
  private readonly qqLoginType: string;
  private readonly deviceState?: string;

  constructor(cookie: string, favoriteTrackSet?: Set<string>, favoriteArtistSet?: Set<string>, favoriteAlbumSet?: Set<string>, userPlaylistSet?: Set<string>, deviceState?: string) {
    super(cookie, 'qq', favoriteTrackSet, favoriteArtistSet, favoriteAlbumSet, userPlaylistSet);
    const credentials = normalizeQQCredentials(cookie);
    this.uin = credentials.uin;
    this.qm_keyst = credentials.qm_keyst;
    this.qqLoginType = this.getCookieValue('loginType') || '2';
    this.deviceState = deviceState;
  }

  private async call(route: string, query: Record<string, any> = {}, keepEnvelope = false): Promise<any> {
    const result = await this.callModule(route, {
      ...query,
      uin: this.uin,
      qm_keyst: this.qm_keyst
    }, {}, keepEnvelope);
    return result;
  }

  async getPlaylists(offset: number, limit: number, category?: string): Promise<PlaylistPage> {
    const categoryMap = getQQPlaylistCategoryMap();
    const resolvedCategory = category || Object.keys(categoryMap)[0];
    if (!resolvedCategory || !categoryMap[resolvedCategory]) {
      return { items: [], offset, limit, hasMore: false };
    }

    const query = { offset, limit, category: resolvedCategory };
    const playlists = await this.call('top_playlist', query);
    const items = (playlists.playlists || playlists.toplists || []).map((item: any) => this.playlistFavorites.apply(mapPlaylist(item)));
    return { items, offset, limit, hasMore: items.length === limit };
  }

  async getPlaylistCategories(): Promise<PlaylistCategory[]> {
    return this.cachedUntilNextLocalMidnight('playlist/category', {}, () => (
      getQQPlaylistCategoryEntries().map(([key, label]) => ({ key, label }))
    ));
  }

  async getToplist(): Promise<ToplistGroup[]> {
    const raw = await this.call('toplist_detail_v2');
    const groups = Array.isArray(raw) ? raw : raw.data || raw.group || [];
    return groups.map((group: any) => ({
      name: group.name || group.groupName || '',
      displayType: group.displayType || 'TOP_3',
      list: (group.list || group.toplist || []).map((toplist: any) => ({
        id: String(toplist.id ?? toplist.topId ?? ''),
        name: toplist.name || toplist.title || '',
        coverUrl: toplist.coverUrl || toplist.coverImgUrl || toplist.headPicUrl || '',
        updateFrequency: toplist.updateFrequency || toplist.updateTips || '',
        tracks: (toplist.tracks || toplist.songList || toplist.song || []).slice(0, 3).map((track: any) => ({
          name: track.first || track.songname || track.name || track.title || '',
          artistName: track.second || track.singername || track.singerName || ''
        })),
        targetType: toplist.targetType || ''
      }))
    }));
  }

  async getToplistTracks(id: string, offset: number, limit: number): Promise<PlaylistDetail> {
    const raw = await this.call('toplist_songs_v2', { topId: id, offset, limit });
    const playlist = raw.playlist;
    if (!playlist) {
      throw new NotFoundError('Toplist not found');
    }
    const tracks = (playlist.tracks || []).map((item: any) => this.withFavoriteTrack(mapTrack(item)));
    return this.playlistFavorites.apply({ ...mapPlaylist(playlist), tracks });
  }

  async getNewTracks(): Promise<Track[]> {
    const raw = await this.call('top_song');
    const tracks = this.toArrayPayload(raw, ['data', 'songs', 'songlist']);
    return tracks.map((item: any) => this.withFavoriteTrack(mapTrack(item)));
  }

  async getTopArtists(): Promise<Artist[]> {
    const raw = await this.call('top_artists');
    const artists = this.toArrayPayload(raw, ['artists', 'list']);
    return this.withFavoriteArtists(artists.map((item: any) => mapArtist(item)));
  }

  async getArtists(offset: number, limit: number): Promise<ArtistPage> {
    const raw = await this.call('artist_list', { offset, limit, type: -100, area: -100, initial: -100, genre: -100 });
    const items = this.withFavoriteArtists((raw.artists || []).map((item: any) => mapArtist(item)));
    return { items, offset, limit, hasMore: raw.more === true };
  }

  async getRecommendedPlaylist(offset: number, limit: number): Promise<PlaylistPage> {
    const result = await this.call('personalized', { offset, limit });
    const items = (result.result || []).map((item: any) => this.playlistFavorites.apply(mapPlaylist(item)));
    return { items, offset, limit, hasMore: items.length === limit };
  }

  private async fetchPlaylist(id: string, trackLimit: number, limit: number, offset: number): Promise<any> {
    const result = await this.call('playlist_detail', { id, trackLimit, limit, offset });
    if (!result.playlist) {
      throw new NotFoundError('Playlist not found');
    }
    return result.playlist;
  }

  /**
   * offset 是上游原始位置。上游会剔除窗口内不可用的歌曲，并把 trackCount 减去剔除数，
   * 因此中间页可能不足一页；读到的位置达到本次 trackCount 才是末页。
   */
  private async allPlaylistTracks(id: string, playlist: any): Promise<any[]> {
    const tracks: any[] = [...(playlist.tracks || [])];
    const seen = new Set(tracks.map((track: any) => String(track.mid ?? track.id)));
    let page = playlist;
    for (let offset = 0; (page.tracks || []).length > 0 && offset + page.tracks.length < (Number(page.trackCount) || 0);) {
      offset += QQ_PLAYLIST_WINDOW;
      page = await this.fetchPlaylist(id, -1, QQ_PLAYLIST_WINDOW, offset);
      const fresh = (page.tracks || []).filter((track: any) => !seen.has(String(track.mid ?? track.id)));
      if (!fresh.length) break;
      fresh.forEach((track: any) => seen.add(String(track.mid ?? track.id)));
      tracks.push(...fresh);
    }
    return tracks;
  }

  async getPlaylistDetail(id: string, trackLimit: number = -1): Promise<PlaylistDetail> {
    const upstreamLimit = trackLimit === -1 ? QQ_PLAYLIST_WINDOW : trackLimit === 0 ? 1 : trackLimit;
    const playlist = await this.fetchPlaylist(id, trackLimit, upstreamLimit, 0);
    const rawTracks = trackLimit === 0 ? [] : trackLimit === -1
      ? await this.allPlaylistTracks(id, playlist)
      : (playlist.tracks || []).slice(0, upstreamLimit);
    const tracks = rawTracks.map((item: any) => this.withFavoriteTrack(mapTrack(item)));
    const mapped = mapPlaylist(playlist);
    // QQ 详情会将 host_uin 置为 0；仅在身份缺失时通过本人创建列表核实归属。
    // 有效的其他创建者 ID 必须保留，不能因与当前账号不同就额外查询。
    const creatorID = mapped.creator?.id.trim();
    if ((!creatorID || creatorID === '0') && this.uin) {
      // 权限补充失败时保留原始详情，不能阻断公共浏览，也不能授予编辑权限。
      const created = await this.call('user_playlist_created').catch(() => null);
      const owned = (created?.playlist || []).find((item: any) => String(item.id) === id);
      if (owned) mapped.creator = { ...mapPlaylist(owned).creator!, id: this.uin };
    }
    // 全量读取时以实际可用歌曲数为准，上游 trackCount 只扣除了首个窗口内剔除的歌曲。
    return this.playlistFavorites.apply({ ...mapped, ...(trackLimit === -1 ? { trackCount: tracks.length } : {}), tracks },
      typeof playlist.subscribed === 'boolean' ? playlist.subscribed : undefined);
  }

  async getDailyTracks(): Promise<Track[]> {
    const result = await this.call('recommend_songs');
    const tracks = this.toArrayPayload(result, ['dailySongs', 'tracks', 'songs']);
    return tracks.map((track: any) => this.withFavoriteTrack(mapTrack(track)));
  }

  async getRoamTracks(): Promise<Track[]> {
    const result = await this.call('personal_fm');
    const tracks = this.toArrayPayload(result, ['tracks', 'songs', 'data']);
    return tracks.map((track: any) => this.withFavoriteTrack(mapTrack(track)));
  }

  async getTrackDetail(id: string): Promise<Track> {
    const result = await this.call('song_detail', { mid: id, ids: id });
    const track = result.songs?.[0];
    if (!track) throw new NotFoundError('Song not found');
    return this.withFavoriteTrack(mapTrack(track));
  }

  /** QQ 相似歌曲接口只接受数字 song id，因此先通过对外使用的 mid 查询歌曲详情。 */
  async getSimilarTracks(id: string): Promise<Track[]> {
    const detail = await this.call('song_detail', { mid: id });
    const songId = detail.songs?.[0]?.id;
    if (songId === undefined || songId === null || String(songId).trim() === '') {
      throw new NotFoundError('Song not found');
    }

    const result = await this.call('similar_track', { id: songId });
    const tracks = this.toArrayPayload(result, ['songs', 'data']);
    return tracks.map((track: any) => this.withFavoriteTrack(mapTrack(track)));
  }

  async getTrackUrl(id: string, quality?: string): Promise<TrackUrl> {
    return resolveTrackUrlWithFallback('qq', quality, () => this.getTrackDetail(id), (candidate) => this.getTrackUrlForQuality(id, candidate));
  }

  async getTrackUrlForQuality(id: string, quality: string): Promise<TrackUrl> {
    const result = await this.call('song_url', {
      mid: id, level: quality,
      ...(this.deviceState ? { qq_android_identity: this.deviceState } : {}),
      loginType: this.qqLoginType
    });
    const audio = Array.isArray(result) ? result[0] : result.data?.[0] || result.data || result.songs?.[0];
    if (!audio?.url) throw new UnplayableError('Song has no playable audio URL');
    return mapTrackUrl({ ...audio, level: audio.level || quality });
  }

  async getTrackLyrics(id: string): Promise<TrackLyrics> {
    const lineLyricsPromise = this.call('lyric', { mid: id }).catch(() => ({}));
    const wordLyricsPromise = this.call('lyric_new', { mid: id }).catch(() => ({}));
    const [lineLyrics, wordLyrics] = await Promise.all([lineLyricsPromise, wordLyricsPromise]);
    return mapTrackLyrics(lineLyrics, wordLyrics);
  }

  async getTrackLineLyric(id: string): Promise<string> {
    const lineLyrics = await this.call('lyric', { mid: id });
    return mapTrackLyrics(lineLyrics).lyrics;
  }

  async getTrackWordLyric(id: string): Promise<string> {
    const wordLyrics = await this.call('lyric_new', { mid: id });
    return mapTrackLyrics({}, wordLyrics).wordLyrics;
  }

  async searchSuggest(keyword: string): Promise<SearchSuggest> {
    const raw = await this.call('search_suggest', { keywords: keyword });
    const result = mapSearchSuggest(raw);
    const artists = this.withFavoriteArtists(result.artists);
    const albums = this.withFavoriteAlbums(result.albums);
    return { ...result, songs: this.withFavoriteTracks(result.songs), artists, albums };
  }

  async searchTracks(keyword: string, offset: number, limit: number): Promise<TrackPage> {
    const raw = await this.call('cloudsearch', { keywords: keyword, type: 1, offset, limit });
    const result = raw.result || {};
    const items = Array.isArray(result.songs) ? this.withFavoriteTracks(result.songs.map((item: any) => mapTrack(item))) : [];
    const total = result.songCount || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async searchArtists(keyword: string, offset: number, limit: number): Promise<ArtistPage> {
    const raw = await this.call('cloudsearch', { keywords: keyword, type: 100, offset, limit });
    const result = raw.result || {};
    const items = this.withFavoriteArtists(Array.isArray(result.artists) ? result.artists.map((item: any) => mapArtist(item)) : []);
    const total = result.artistCount || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async searchAlbums(keyword: string, offset: number, limit: number): Promise<AlbumPage> {
    const raw = await this.call('cloudsearch', { keywords: keyword, type: 10, offset, limit });
    const result = raw.result || {};
    const items = this.withFavoriteAlbums(Array.isArray(result.albums) ? result.albums.map((item: any) => mapAlbum(item)) : []);
    const total = result.albumCount || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async searchPlaylists(keyword: string, offset: number, limit: number): Promise<PlaylistPage> {
    const raw = await this.call('cloudsearch', { keywords: keyword, type: 1000, offset, limit });
    const result = raw.result || {};
    const items = Array.isArray(result.playlists) ? result.playlists.map((item: any) => this.playlistFavorites.apply(mapPlaylist(item))) : [];
    const total = result.playlistCount || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async getArtistDetail(id: string, trackLimit: number = -1): Promise<ArtistDetail> {
    const raw = await this.call('artist_detail', { id });
    const data = raw.data?.artist || raw.artist || raw.data || raw;
    const detail = mapArtistDetail(data);
    detail.favorite = this.hasFavoriteArtist(detail.id);
    if (trackLimit !== 0) {
      const limit = trackLimit === -1 ? 1000 : trackLimit;
      const tracks = await this.call('artist_tracks', { id, order: 'hot', offset: 0, limit });
      detail.tracks = (tracks.songs || []).map((item: any) => {
        const track = this.withFavoriteTrack(mapTrack(item));
        return { ...track, artists: this.withFavoriteArtists(track.artists) };
      });
    }
    return detail;
  }

  async getArtistTracks(id: string, order: string, offset: number, limit: number): Promise<TrackPage> {
    const raw = await this.call('artist_tracks', { id, order, offset, limit });
    const items = Array.isArray(raw.songs) ? this.withFavoriteTracks(raw.songs.map((item: any) => mapTrack(item))) : [];
    const total = raw.total || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async getArtistAlbums(id: string, offset: number, limit: number): Promise<AlbumPage> {
    const raw = await this.call('artist_album', { id, offset, limit });
    const items = this.withFavoriteAlbums(Array.isArray(raw.hotAlbums) ? raw.hotAlbums.map((item: any) => mapAlbum(item)) : []);
    const total = raw.total || 0;
    return { items, offset, limit, hasMore: offset + items.length < total };
  }

  async getAlbumDetail(id: string, trackLimit: number = -1): Promise<AlbumDetail> {
    const raw = await this.call('album', { id, trackLimit });
    const detail = mapAlbumDetail(raw);
    detail.favorite = this.hasFavoriteAlbum(detail.id);
    if (detail.artist) detail.artist.favorite = this.hasFavoriteArtist(detail.artist.id);
    detail.tracks = trackLimit !== 0 ? this.withFavoriteTracks(detail.tracks).map((track) => ({
      ...track,
      album: { ...track.album, favorite: this.hasFavoriteAlbum(track.album.id) },
      artists: this.withFavoriteArtists(track.artists)
    })) : [];
    return detail;
  }

  private async loadUserPlaylists(): Promise<{ items: Playlist[]; likedPlaylist?: Playlist }> {
    const result = await this.call('user_playlist', { uin: this.uin });
    const playlists: any[] = result.playlist || [];
    const liked = playlists.find(item => Number(item.dirId) === 201 && item.subscribed !== true
      && (!String(item.creator?.userId || item.userId || '') || String(item.creator?.userId || item.userId) === this.uin));
    const items = playlists.map(item => mapPlaylist(item));
    this.replaceUserPlaylists(items);
    return { items, likedPlaylist: liked ? mapPlaylist(liked) : undefined };
  }

  async getUserPlaylist(): Promise<Playlist[]> {
    const { items, likedPlaylist } = await this.loadUserPlaylists();
    return items.filter(item => item.id !== likedPlaylist?.id);
  }

  async userArtists(): Promise<Artist[]> {
    const artists = await this.loadSubscribedItems(
      (offset, limit) => this.call('artist_sublist', { offset, limit }, true),
      mapArtist
    );
    this.replaceFavoriteArtists(artists);
    return artists;
  }

  async userAlbums(): Promise<Album[]> {
    const albums = await this.loadSubscribedItems(
      (offset, limit) => this.call('album_sublist', { offset, limit }, true),
      mapAlbum
    );
    this.replaceFavoriteAlbums(albums);
    return albums;
  }

  async userFavoriteTracks(): Promise<Track[]> {
    const { likedPlaylist: favoritePlaylist } = await this.loadUserPlaylists();
    if (!favoritePlaylist) {
      this.clearFavoriteTracks();
      return [];
    }
    const detail = await this.getPlaylistDetail(favoritePlaylist.id);
    const tracks = detail.tracks || [];
    this.clearFavoriteTracks();
    tracks.forEach((track: Track) => this.addFavoriteTrack(track.id));
    return this.withFavoriteTracks(tracks);
  }

  async getUserMe(): Promise<UserProfile> {
    const raw = await this.call('user_detail', { uin: this.uin });
    return mapUserDetail(raw);
  }

  async favoriteTrack(id: string, status: boolean): Promise<{ success: boolean; status: boolean }> {
    const curStatus = this.hasFavoriteTrack(id);
    const detail = await this.call('song_detail', { mid: id });
    const songId = detail.songs?.[0]?.id;
    if (songId === undefined || songId === null || String(songId).trim() === '') {
      throw new NotFoundError('Song not found');
    }
    const result = await this.call('like', { id: songId, like: status ? 'true' : 'false', loginType: this.qqLoginType });
    if (result?.success !== true && Number(result?.result?.tid) <= 0) {
      return { success: false, status: curStatus };
    }
    if (status) {
      this.addFavoriteTrack(id);
    } else {
      this.removeFavoriteTrack(id);
    }
    return { success: true, status };
  }

  async createPlaylist(name: string): Promise<Playlist> {
    const raw = await this.call('playlist_create', { name });
    const playlist = raw.playlist || raw;
    return mapPlaylist({
      id: playlist.id,
      name: playlist.name || name,
      description: playlist.description || '',
      creator: { userId: this.uin, nickname: '' }
    });
  }

  /** 无法解析的歌曲单独返回失败，其余歌曲一次提交到上游收藏接口。 */
  async favoriteTracks(ids: string[], status: boolean): Promise<{ id: string }[]> {
    const { songs, failures } = await this.writableSongs(ids);
    if (!songs.length) return failures;
    const result = await this.call('like', {
      ids: songs.map((song) => song.songId).join(','), like: status ? 'true' : 'false', loginType: this.qqLoginType
    });
    if (result?.success !== true) throw new UpstreamError('QQ 音乐收藏歌曲失败');
    for (const { id } of songs) {
      if (status) this.addFavoriteTrack(id); else this.removeFavoriteTrack(id);
    }
    return failures;
  }

  async deletePlaylist(id: string): Promise<{ success: boolean }> {
    await this.call('playlist_delete', { id });
    return { success: true };
  }

  async updatePlaylist(id: string, name: string, description: string): Promise<Playlist> {
    await this.call('playlist_update', { id, name, desc: description });
    const detail = await this.getPlaylistDetail(id, 0);
    return { ...detail, name: name || detail.name, description };
  }

  async addTrackToPlaylist(playlistId: string, trackId: string): Promise<{ success: boolean }> {
    const songId = await this.resolveWritableSongId(trackId);
    await this.call('playlist_tracks', { pid: playlistId, tracks: String(songId), op: 'add' });
    return { success: true };
  }

  async addTracksToPlaylist(playlistId: string, trackIds: string[]): Promise<{ id: string }[]> {
    const { songs, failures } = await this.writableSongs(trackIds);
    if (songs.length) {
      await this.call('playlist_tracks', { pid: playlistId, tracks: songs.map((song) => song.songId).join(','), op: 'add' });
    }
    return failures;
  }

  async removeTrack(playlistId: string, trackId: string): Promise<{ success: boolean }> {
    const songId = await this.resolveWritableSongId(trackId);
    await this.call('playlist_tracks', { pid: playlistId, tracks: String(songId), op: 'del' });
    return { success: true };
  }

  async favoritePlaylist(id: string, status: boolean): Promise<{ success: boolean; status: boolean }> {
    const raw = await this.call('playlist_subscribe', { id, t: status ? 1 : 0 });
    const result = raw.body || raw;
    if (raw.success === false || Number(result.retCode ?? result.code ?? 0) !== 0) {
      return { success: false, status: !status };
    }
    this.setUserPlaylist(id, status);
    this.playlistFavorites.set(id, status);
    return { success: true, status };
  }

  async favoriteArtist(id: string, status: boolean): Promise<{ success: boolean; status: boolean }> {
    const raw = await this.call('artist_sub', { id, t: status ? 1 : 0 });
    const result = raw.body || raw;
    const success = Number(result.retCode ?? result.code ?? 0) === 0;
    if (success) this.setFavoriteArtist(id, status);
    return { success, status: success ? status : this.hasFavoriteArtist(id) };
  }

  async favoriteAlbum(id: string, status: boolean): Promise<{ success: boolean; status: boolean }> {
    const raw = await this.call('album_sub', { id, t: status ? 1 : 0 });
    const result = raw.body || raw;
    const success = Number(result.retCode ?? result.code ?? 0) === 0;
    if (success) this.setFavoriteAlbum(id, status);
    return { success, status: success ? status : this.hasFavoriteAlbum(id) };
  }

  private async resolveWritableSongId(id: string): Promise<string | number> {
    if (/^\d+$/.test(id)) {
      return id;
    }

    const detail = await this.call('song_detail', { mid: id });
    const songId = detail.songs?.[0]?.id;
    if (songId === undefined || songId === null || String(songId).trim() === '') {
      throw new NotFoundError('Song not found');
    }
    return songId;
  }

  /** QQ 写入使用数字 ID，详情解析失败不能阻断其它歌曲的提交。 */
  private async writableSongs(ids: string[]): Promise<{ songs: { id: string; songId: string | number }[]; failures: { id: string }[] }> {
    const songs: { id: string; songId: string | number }[] = [];
    const failures: { id: string }[] = [];
    for (const id of ids) {
      try { songs.push({ id, songId: await this.resolveWritableSongId(id) }); }
      catch { failures.push({ id }); }
    }
    return { songs, failures };
  }

}
