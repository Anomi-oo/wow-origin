const getUserPlaylist = require('./user_playlist')
const getPlaylistDetail = require('./playlist_detail')

/** 每次向上游请求的原始位置窗口大小。 */
const WINDOW = 1000

/**
 * offset 是上游原始位置。上游会剔除窗口内不可用的歌曲，并把 trackCount 减去剔除数，
 * 因此中间页可能不足一页；读到的位置达到本次 trackCount 才是末页。
 */
module.exports = async (query, request) => {
  const userPlaylist = await getUserPlaylist(query, request)
  const favoritePlaylist = (userPlaylist.playlist || []).find((playlist) => playlist.name === '我喜欢')

  if (!favoritePlaylist) {
    throw new Error('Favorite playlist not found')
  }

  const tracks = []
  const seen = new Set()
  let playlist
  for (let offset = 0; ; offset += WINDOW) {
    const playlistDetail = await getPlaylistDetail({
      id: favoritePlaylist.id,
      limit: WINDOW,
      offset,
      uin: query.uin,
      qm_keyst: query.qm_keyst
    }, request)
    const page = playlistDetail.playlist || playlistDetail
    playlist = playlist || page
    const pageTracks = page.tracks || []
    const fresh = pageTracks.filter((track) => !seen.has(String(track.mid ?? track.id)))
    fresh.forEach((track) => seen.add(String(track.mid ?? track.id)))
    tracks.push(...fresh)
    if (!fresh.length || offset + pageTracks.length >= (Number(page.trackCount) || 0)) break
  }

  return {
    ids: tracks.map((track) => Number(track.id)),
    playlist: { ...playlist, trackCount: tracks.length, tracks },
    tracks
  }
}

// 旧实现保留作注释，后续需要时可回退或参考。
/*
module.exports = async (query, request) => {
  const data = {
    "uin": query.uin || ''
  }
  // console.log('Response:', JSON.stringify(response, null, 2))
  
  // 提取所有歌单的ID
  const ids = response.body.v_list.map(playlist => Number(playlist.tid))
  
  return {
    ids: ids
  }
}
*/
