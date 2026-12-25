const express = require('express')
const request = require('supertest')
const { createWowRouter } = require('aduoer-wow-sdk')
const { NeteaseClient } = require('../../../dist/clients/NeteaseClient')
const { QQClient } = require('../../../dist/clients/QQClient')

const song = (id) => ({ id, name: `歌曲 ${id}`, ar: [], al: {} })
const range = (start, count) => Array.from({ length: count }, (_, index) => start + index)

function routerFor(client) {
  const app = express()
  app.use(createWowRouter({
    resolveContext: async () => ({ adapter: client, stateless: false }),
    validateResponses: true
  }))
  return app
}

/** 模拟网易云：tracks 最多 1000 首（受 n 限制），trackIds 完整，song/detail 单次最多 1000 首。 */
function neteaseUpstream(total, { likedId } = {}) {
  const ids = range(1, total)
  return jest.fn(async (route, { query }) => {
    if (route === 'user/playlist') {
      return { code: 200, more: false, playlist: [{ id: likedId, specialType: 5, subscribed: false, name: '我喜欢的音乐', trackCount: total, creator: {} }] }
    }
    if (route === 'playlist/detail') {
      const n = Math.min(Number(query.n) || 1000, 1000)
      return { code: 200, playlist: { id: query.id, name: '大歌单', trackCount: total, creator: {}, tracks: ids.slice(0, n).map(song), trackIds: ids.map((id) => ({ id })) } }
    }
    if (route === 'song/detail') {
      const requested = query.ids.split(',')
      if (requested.length > 1000) throw new Error('song/detail accepts at most 1000 ids')
      return { code: 200, songs: requested.map((id) => song(Number(id))) }
    }
    throw new Error(`Unexpected route: ${route}`)
  })
}

describe('歌单歌曲超过 1000 首', () => {
  afterEach(() => { delete global.__musicPlatformFactory__ })

  test('网易云完整详情按 trackIds 分批补齐 1000 首之后的歌曲', async () => {
    const callModule = neteaseUpstream(2500)
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new NeteaseClient('MUSIC_U=u').getPlaylistDetail('9')

    expect(detail.trackCount).toBe(2500)
    expect(detail.tracks.map((track) => track.id)).toEqual(range(1, 2500).map(String))
    const batches = callModule.mock.calls.filter(([route]) => route === 'song/detail').map(([, { query }]) => query.ids.split(',').length)
    expect(batches).toEqual([375, 375, 375, 375])
  })

  test('网易云 song/detail 最多 4 路并发，每批不超过 1000 首', async () => {
    const upstream = neteaseUpstream(12000)
    let active = 0
    let peak = 0
    const callModule = jest.fn(async (route, options) => {
      if (route !== 'song/detail') return upstream(route, options)
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return upstream(route, options)
    })
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new NeteaseClient('MUSIC_U=u').getPlaylistDetail('9')

    expect(detail.tracks).toHaveLength(12000)
    expect(peak).toBe(4)
    const batches = callModule.mock.calls.filter(([route]) => route === 'song/detail').map(([, { query }]) => query.ids.split(',').length)
    expect(batches).toEqual(Array(11).fill(1000))
  })

  test('网易云 song/detail 缺少 songs 时报错，不悄悄少返回歌曲', async () => {
    const upstream = neteaseUpstream(1500)
    const callModule = jest.fn((route, options) => route === 'song/detail' ? Promise.resolve({ code: 200 }) : upstream(route, options))
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    await expect(new NeteaseClient('MUSIC_U=u').getPlaylistDetail('9')).rejects.toThrow('网易云音乐歌曲详情请求失败')
  })

  test('网易云 song/detail 偶发漏歌时只重查缺失的歌曲', async () => {
    const upstream = neteaseUpstream(1500)
    let dropped = false
    const callModule = jest.fn(async (route, options) => {
      const result = await upstream(route, options)
      if (route === 'song/detail' && !dropped && options.query.ids.split(',').includes('1200')) { dropped = true; return { ...result, songs: result.songs.filter((item) => item.id !== 1200) } }
      return result
    })
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new NeteaseClient('MUSIC_U=u').getPlaylistDetail('9')

    expect(detail.tracks.map((track) => track.id)).toEqual(range(1, 1500).map(String))
    const requested = callModule.mock.calls.filter(([route]) => route === 'song/detail').map(([, { query }]) => query.ids)
    expect(requested.slice(0, -1).join(',')).toBe(range(1001, 500).join(','))
    expect(requested.at(-1)).toBe('1200')
  })

  test('网易云 trackLimit 为正数时只返回前 N 首且不请求 song/detail', async () => {
    const callModule = neteaseUpstream(2500)
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new NeteaseClient('MUSIC_U=u').getPlaylistDetail('9', 20)

    expect(detail.tracks).toHaveLength(20)
    expect(callModule).not.toHaveBeenCalledWith('song/detail', expect.anything())
  })

  test('网易云 /playlist/detail 分页读取 1000 首之后的歌曲并声明 playlistDetailPage', async () => {
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule: neteaseUpstream(1250) }) }
    const app = routerFor(new NeteaseClient('MUSIC_U=u'))

    const status = await request(app).get('/v1/status')
    expect(status.body.data.capabilities).toEqual(expect.arrayContaining(['playlistDetailPage', 'favoriteTracksPage']))

    const middle = await request(app).get('/v1/playlist/detail?id=9&offset=1100&limit=100')
    expect(middle.status).toBe(200)
    expect(middle.body.data).toMatchObject({ offset: 1100, limit: 100, hasMore: true, totalCount: 1250 })
    expect(middle.body.data.tracks.map((track) => track.id)).toEqual(range(1101, 100).map(String))

    const last = await request(app).get('/v1/playlist/detail?id=9&offset=1200&limit=100')
    expect(last.body.data).toMatchObject({ hasMore: false, totalCount: 1250 })
    expect(last.body.data.tracks).toHaveLength(50)
  })

  test('网易云分页首页刷新 trackIds 快照，后续页只请求本页歌曲详情', async () => {
    const callModule = neteaseUpstream(1250)
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }
    const client = new NeteaseClient('MUSIC_U=snapshot')
    const routes = () => callModule.mock.calls.map(([route]) => route)

    await client.getPlaylistDetailPage('31', 0, 100)
    expect(routes()).toEqual(['playlist/detail'])

    callModule.mockClear()
    const second = await client.getPlaylistDetailPage('31', 100, 100)
    expect(routes()).toEqual(['song/detail'])
    expect(second).toMatchObject({ name: '大歌单', totalCount: 1250, hasMore: true })
    expect(second.tracks.map((track) => track.id)).toEqual(range(101, 100).map(String))

    callModule.mockClear()
    await new NeteaseClient('MUSIC_U=other').getPlaylistDetailPage('31', 100, 100)
    expect(routes()).toEqual(['playlist/detail', 'song/detail'])
  })

  test('网易云增删歌曲或收藏歌曲后丢弃 trackIds 快照', async () => {
    const callModule = neteaseUpstream(1250, { likedId: 32 })
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }
    const client = new NeteaseClient('MUSIC_U=writer')
    const routes = () => callModule.mock.calls.map(([route]) => route)
    callModule.mockImplementation(async (route, options) => route === 'playlist/tracks' || route === 'song/like'
      ? { code: 200 }
      : neteaseUpstream(1250, { likedId: 32 })(route, options))

    await client.getPlaylistDetailPage('31', 0, 100)
    await client.addTrackToPlaylist('31', '999')
    callModule.mockClear()
    await client.getPlaylistDetailPage('31', 100, 100)
    expect(routes()).toEqual(['playlist/detail', 'song/detail'])

    await client.userFavoriteTracksPage(0, 100)
    await client.favoriteTrack('1', false)
    callModule.mockClear()
    await client.userFavoriteTracksPage(100, 100)
    expect(routes()).toEqual(['user/playlist', 'playlist/detail', 'song/detail'])
  })

  test('网易云收藏歌曲分页用完整 trackIds 刷新收藏状态', async () => {
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule: neteaseUpstream(1500, { likedId: 7 }) }) }
    const favoriteIds = new Set(['stale'])
    const client = new NeteaseClient('MUSIC_U=u', favoriteIds)

    const page = await client.userFavoriteTracksPage(1400, 100)

    expect(page).toMatchObject({ offset: 1400, limit: 100, hasMore: false, totalCount: 1500 })
    expect(page.items.map((track) => track.id)).toEqual(range(1401, 100).map(String))
    expect(page.items.every((track) => track.favorite)).toBe(true)
    expect(favoriteIds.size).toBe(1500)
    expect(favoriteIds.has('1')).toBe(true)
    expect(favoriteIds.has('stale')).toBe(false)
  })

  test('网易云收藏歌曲全量读取不再截断为 1000 首', async () => {
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule: neteaseUpstream(1500, { likedId: 7 }) }) }
    const favoriteIds = new Set()

    const tracks = await new NeteaseClient('MUSIC_U=u', favoriteIds).userFavoriteTracks()

    expect(tracks).toHaveLength(1500)
    expect(favoriteIds.has('1500')).toBe(true)
  })

  test('网易云云盘歌单没有 trackIds 时按 offset 读完全部歌曲', async () => {
    const callModule = jest.fn(async (route, { query }) => {
      if (route !== 'playlist/detail') throw new Error(`Unexpected route: ${route}`)
      const offset = Number(query.offset) || 0
      return { code: 200, playlist: { id: 'cloud-storage', name: '云盘音乐', trackCount: 1200, creator: {}, tracks: range(offset + 1, Math.max(0, Math.min(Number(query.n), 1200 - offset))).map(song) } }
    })
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new NeteaseClient('MUSIC_U=u').getPlaylistDetail('cloud-storage')

    expect(detail.tracks.map((track) => track.id)).toEqual(range(1, 1200).map(String))
    expect(callModule.mock.calls.map(([, { query }]) => query.offset)).toEqual([undefined, 1000])
  })

  /** 模拟 QQ：offset 为原始位置，窗口内不可用歌曲被剔除，trackCount 同步减去剔除数。 */
  function qqUpstream(total, unavailable) {
    return jest.fn(async (route, { query }) => {
      if (route !== 'playlist/detail') throw new Error(`Unexpected route: ${route}`)
      const offset = Number(query.offset) || 0
      const window = range(offset + 1, Math.max(0, Math.min(Number(query.limit), total - offset)))
      const songs = window.filter((id) => !unavailable.has(id))
      return { code: 200, playlist: { id: query.id, name: '大歌单', trackCount: total - (window.length - songs.length), creator: { userId: 1 }, tracks: songs.map((id) => ({ ...song(id), mid: `m${id}` })) } }
    })
  }

  test('QQ 完整详情跨窗口读完，中间页不足一页时继续读取', async () => {
    const callModule = qqUpstream(2003, new Set([5, 1500, 2002]))
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new QQClient('uin=o1; qm_keyst=key').getPlaylistDetail('987654321')

    expect(detail.tracks).toHaveLength(2000)
    expect(detail.trackCount).toBe(2000)
    expect(detail.tracks.at(-1).id).toBe('m2003')
    expect(callModule.mock.calls.map(([, { query }]) => query.offset)).toEqual([0, 1000, 2000])
  })

  test('QQ 末窗口被剔除歌曲后不再多请求一页', async () => {
    const callModule = qqUpstream(1000, new Set([10]))
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new QQClient('uin=o1; qm_keyst=key').getPlaylistDetail('987654321')

    expect(detail.tracks).toHaveLength(999)
    expect(callModule).toHaveBeenCalledTimes(1)
  })

  test('QQ 上游忽略 offset 时不会重复追加歌曲', async () => {
    const callModule = jest.fn(async () => ({ code: 200, playlist: { id: '26', name: '榜单', trackCount: 3000, creator: { userId: 1 }, tracks: range(1, 1000).map((id) => ({ ...song(id), mid: `m${id}` })) } }))
    global.__musicPlatformFactory__ = { getPlatform: () => ({ callModule }) }

    const detail = await new QQClient('uin=o1; qm_keyst=key').getPlaylistDetail('26')

    expect(detail.tracks).toHaveLength(1000)
    expect(callModule).toHaveBeenCalledTimes(2)
  })
})

describe('QQ likelist 模块', () => {
  test('跨窗口读完我喜欢，不再截断为 1000 首', async () => {
    const total = 2003
    const unavailable = new Set([5, 1500])
    const request = jest.fn(async (module, method, data) => {
      if (method === 'uniform_get_Dissinfo') {
        const window = range(data.song_begin + 1, Math.max(0, Math.min(data.song_num, total - data.song_begin)))
        const songs = window.filter((id) => !unavailable.has(id))
        return { body: { dirinfo: { id: 1824599357, title: '我喜欢', songnum: total - (window.length - songs.length) }, songlist: songs.map((id) => ({ id, mid: `m${id}`, name: `歌曲 ${id}` })) } }
      }
      return { body: {} }
    })
    jest.resetModules()
    jest.doMock('../../../platforms/qqmusic/module/user_playlist', () => async () => ({ playlist: [{ id: 1824599357, name: '我喜欢' }] }))
    const isolated = require('../../../platforms/qqmusic/module/likelist')

    const result = await isolated({ uin: '1', qm_keyst: 'key' }, request)

    expect(result.ids).toHaveLength(2001)
    expect(result.ids.at(-1)).toBe(2003)
    expect(result.playlist.trackCount).toBe(2001)
    expect(request.mock.calls.map(([, , data]) => data.song_begin)).toEqual([0, 1000, 2000])
  })
})
