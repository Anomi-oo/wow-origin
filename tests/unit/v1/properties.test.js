jest.mock('../../../core/Logger', () => {
  const Logger = jest.requireActual('../../../core/Logger')
  Logger.createConsole = () => console
  return Logger
})

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const express = require('express')
const request = require('supertest')

function makeWorkDir() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wow-properties-'))
  fs.mkdirSync(path.join(workDir, 'data'), { recursive: true })
  return workDir
}

describe('SQLite properties store & admin API', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key]
    }
    Object.assign(process.env, originalEnv)
  })

  test('首次启动写入白名单默认值或继承环境变量，后续重启存在则不动且仅同步说明', () => {
    const { createLocalPropertyStore, sqliteAccountsFilePath } = require('../../../dist/storage')
    const workDir = makeWorkDir()
    try {
      const store = createLocalPropertyStore(workDir, {
        ALLOW_DOWNLOAD: 'false',
        LX_SOURCE_URL: 'https://source.test/primary.js',
        LX_SOURCE_URL0: 'https://source.test/primary.js',
        LX_SOURCE_URL1: 'ftp://invalid.test/bad.js',
        LX_SOURCE_URL2: 'https://source.test/backup.js'
      })

      expect(store.get('allow_download')).toBe('false')
      expect(store.get('lx_source_urls')).toBe('https://source.test/primary.js\nhttps://source.test/backup.js')
      expect(store.list().map(item => item.key)).toEqual(['allow_download', 'lx_source_urls'])

      store.update({
        allow_download: 'true',
        lx_source_urls: 'https://source.test/custom.js'
      })
      store.close()

      // 模拟旧说明与非白名单脏记录；重启时修改环境变量不应覆盖数据库中已保存的 value
      const db = new DatabaseSync(sqliteAccountsFilePath(workDir))
      db.prepare('UPDATE properties SET description = ? WHERE key = ?').run('旧版说明', 'allow_download')
      db.prepare('INSERT INTO properties (key, value, description) VALUES (?, ?, ?)').run('rogue_key', '123', '非法项')
      db.close()

      const reopened = createLocalPropertyStore(workDir, {
        ALLOW_DOWNLOAD: 'false',
        LX_SOURCE_URL: 'https://source.test/override.js'
      })
      expect(reopened.get('allow_download')).toBe('true')
      expect(reopened.get('lx_source_urls')).toBe('https://source.test/custom.js')
      expect(reopened.get('rogue_key')).toBeUndefined()
      expect(reopened.list().map(item => item.key)).toEqual(['allow_download', 'lx_source_urls'])
      expect(reopened.list()[0].description).not.toBe('旧版说明')
      reopened.close()
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('管理员鉴权、白名单拦截、格式校验与数据库失败回滚', async () => {
    const { createLocalPropertyStore } = require('../../../dist/storage')
    const { createDashboardRouter } = require('../../../dist/dashboard')
    const workDir = makeWorkDir()
    try {
      const propertyStore = createLocalPropertyStore(workDir, {})
      const onPropertiesChanged = jest.fn()

      // 未启用管理员密码时 404
      const disabledApp = express().use(express.json()).use('/app/api', createDashboardRouter({ propertyStore }))
      await request(disabledApp).get('/app/api/properties').expect(404)
      await request(disabledApp).put('/app/api/properties').send({ allow_download: 'true' }).expect(404)

      // EdgeOne / 未挂载 propertyStore 时 propertiesEnabled 为 false 且接口返回 404
      const edgeApp = express().use(express.json()).use('/app/api', createDashboardRouter({
        adminManagementPassword: 'secret',
        edgeone: true
      }))
      const edgeStatus = await request(edgeApp).get('/app/api/status').expect(200)
      expect(edgeStatus.body.data.propertiesEnabled).toBe(false)
      await request(edgeApp).get('/app/api/properties').set('Authorization', 'Bearer secret').expect(404)

      const app = express().use(express.json()).use('/app/api', createDashboardRouter({
        adminManagementPassword: 'secret',
        propertyStore,
        onPropertiesChanged
      }))
      const status = await request(app).get('/app/api/status').expect(200)
      expect(status.body.data.propertiesEnabled).toBe(true)

      await request(app).get('/app/api/properties').set('Authorization', 'Bearer wrong').expect(401)
      const initial = await request(app).get('/app/api/properties').set('Authorization', 'Bearer secret').expect(200)
      expect(initial.headers['cache-control']).toBe('no-store')
      expect(initial.body.data).toEqual([
        expect.objectContaining({ key: 'allow_download', value: 'true', type: 'boolean', editable: true }),
        expect.objectContaining({ key: 'lx_source_urls', value: '', type: 'url_list', editable: true })
      ])

      // 非白名单 key、裸对象、空对象、非法布尔值、非法 URL、超 10 条 URL 均拒绝且不污染已有数据
      for (const badPayload of [
        {},
        { allow_download: 'false' },
        { properties: {}, extra: 1 },
        { properties: {} },
        { properties: { unknown_key: 'true' } },
        { properties: { allow_download: 'false', extra_key: '1' } },
        { properties: { allow_download: 'yes' } },
        { properties: { allow_download: 'false', lx_source_urls: 'javascript:alert(1)' } },
        { properties: { lx_source_urls: Array.from({ length: 11 }, (_, index) => `https://source.test/${index}.js`).join('\n') } }
      ]) {
        await request(app)
          .put('/app/api/properties')
          .set('Authorization', 'Bearer secret')
          .send(badPayload)
          .expect(400)
      }
      expect(propertyStore.get('allow_download')).toBe('true')
      expect(onPropertiesChanged).not.toHaveBeenCalled()

      // 合法保存：自动去重并触发实时回调
      const saved = await request(app)
        .put('/app/api/properties')
        .set('Authorization', 'Bearer secret')
        .send({
          properties: {
            allow_download: 'false',
            lx_source_urls: ['https://source.test/a.js', 'https://source.test/a.js', 'https://source.test/b.js'].join('\n')
          }
        })
        .expect(200)
      expect(onPropertiesChanged).toHaveBeenCalledTimes(1)
      expect(saved.body.data).toEqual([
        expect.objectContaining({ key: 'allow_download', value: 'false' }),
        expect.objectContaining({ key: 'lx_source_urls', value: 'https://source.test/a.js\nhttps://source.test/b.js' })
      ])

      // Tauri 桌面版免密可读写
      process.env.WOW_DESKTOP = '1'
      await request(disabledApp).get('/app/api/properties').expect(200)
      delete process.env.WOW_DESKTOP

      // 数据库写入失败返回 500 且不触发实时更新回调
      jest.spyOn(propertyStore, 'update').mockImplementationOnce(() => {
        throw new Error('sqlite write failed')
      })
      await request(app)
        .put('/app/api/properties')
        .set('Authorization', 'Bearer secret')
        .send({ properties: { allow_download: 'false' } })
        .expect(500)
      expect(onPropertiesChanged).toHaveBeenCalledTimes(1)

      propertyStore.close()
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('Cloudflare 端只读展示全局洛雪源并拦截修改，allow_download 可正常保存', async () => {
    const { createLocalPropertyStore } = require('../../../dist/storage')
    const { createDashboardRouter } = require('../../../dist/dashboard')
    const workDir = makeWorkDir()
    try {
      const propertyStore = createLocalPropertyStore(workDir, {})
      const app = express().use(express.json()).use('/app/api', createDashboardRouter({
        adminManagementPassword: 'secret',
        cloudflare: true,
        propertyStore
      }))

      const list = await request(app).get('/app/api/properties').set('Authorization', 'Bearer secret').expect(200)
      expect(list.body.data).toEqual([
        expect.objectContaining({ key: 'allow_download', editable: true }),
        expect.objectContaining({
          key: 'lx_source_urls',
          editable: false,
          disabledReason: expect.stringContaining('CF_LX_SOURCE_URL')
        })
      ])

      await request(app)
        .put('/app/api/properties')
        .set('Authorization', 'Bearer secret')
        .send({ properties: { lx_source_urls: 'https://source.test/a.js' } })
        .expect(400)

      await request(app)
        .put('/app/api/properties')
        .set('Authorization', 'Bearer secret')
        .send({ properties: { allow_download: 'true' } })
        .expect(200)
      expect(propertyStore.get('allow_download')).toBe('true')

      propertyStore.close()
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('MultiPlatformServer 修改配置后对 /v1/status 和全局洛雪源实时生效，且 /settings 返回管理页 HTML', async () => {
    const { createLocalAccountStore } = require('../../../dist/storage')
    const { MultiPlatformServer } = require('../../../dist/app')
    const workDir = makeWorkDir()
    try {
      delete process.env.ALLOW_DOWNLOAD
      const accountStore = createLocalAccountStore(workDir)
      accountStore.insert({
        platform: 'netease',
        name: '测试账号',
        api_access_key: 'music-token',
        cookie: 'MUSIC_U=test'
      })
      const setGlobalSources = jest.fn()
      const lxSourceManager = {
        start() {},
        async updateAll() {},
        async stop() {},
        async resolveTrackUrl() { return undefined },
        reconcileAccountSources() {},
        setGlobalSources
      }

      const app = await new MultiPlatformServer({
        adminManagementPassword: 'admin-password',
        accountStore,
        lxSourceManager,
        preload: false
      }).initialize()

      const settingsPage = await request(app).get('/settings').expect(200)
      expect(settingsPage.headers['content-type']).toContain('text/html')
      expect(settingsPage.text).toContain('id="settings-page"')

      const before = await request(app).get('/v1/status').set('Authorization', 'Bearer music-token').expect(200)
      expect(before.body.data.allowDownload).toBe(true)

      await request(app)
        .put('/app/api/properties')
        .set('Authorization', 'Bearer admin-password')
        .send({
          properties: {
            allow_download: 'false',
            lx_source_urls: 'https://source.test/live.js'
          }
        })
        .expect(200)

      const after = await request(app).get('/v1/status').set('Authorization', 'Bearer music-token').expect(200)
      expect(after.body.data.allowDownload).toBe(false)
      expect(setGlobalSources).toHaveBeenCalledWith(['https://source.test/live.js'])

      // EdgeOne 模式下不暴露 /settings 路由
      const edgeApp = await new MultiPlatformServer({
        accountStore: { location: 'edgeone', list: () => [], insert() {}, update() {}, delete() {} },
        lxSourceManager,
        edgeone: true,
        serveStatic: false,
        preload: false
      }).initialize()
      await request(edgeApp).get('/settings').expect(404)

      accountStore.close()
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('LxSourceManager.setGlobalSources 支持运行时热加载新全局源并卸载未被引用的旧全局源', async () => {
    const { LxSourceManager, createLxSourceConfigs } = require('../../../dist/lx-resource')
    const workDir = makeWorkDir()
    const scripts = {
      'https://source.test/one.js': `/** @name One */\nglobalThis.lx.on(globalThis.lx.EVENT_NAMES.request, async () => 'https://audio.test/one.mp3')\nglobalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, { sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })`,
      'https://source.test/two.js': `/** @name Two */\nglobalThis.lx.on(globalThis.lx.EVENT_NAMES.request, async () => 'https://audio.test/two.mp3')\nglobalThis.lx.send(globalThis.lx.EVENT_NAMES.inited, { sources: { wy: { type: 'music', actions: ['musicUrl'], qualitys: ['320k'] } } })`
    }
    const manager = new LxSourceManager({
      configs: createLxSourceConfigs(['https://source.test/one.js']),
      workDir,
      downloadSource: async (url) => scripts[url]
    })
    try {
      manager.start()
      await manager.waitForInitialLoad()
      const first = await manager.resolveTrackUrl('netease', '100', 'exhigh')
      expect(first?.url).toBe('https://audio.test/one.mp3')

      manager.setGlobalSources(['https://source.test/two.js'])
      // 等待后台加载新全局源完成
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const current = await manager.resolveTrackUrl('netease', '100', 'exhigh')
        if (current?.url === 'https://audio.test/two.mp3') break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const switched = await manager.resolveTrackUrl('netease', '100', 'exhigh')
      expect(switched?.url).toBe('https://audio.test/two.mp3')

      manager.setGlobalSources([])
      const cleared = await manager.resolveTrackUrl('netease', '100', 'exhigh')
      expect(cleared).toBeUndefined()

      // 若某源首次下载失败，后续再次保存同一全局源应重新触发加载
      let flakyAttempts = 0
      const flakyUrl = 'https://source.test/flaky.js'
      scripts[flakyUrl] = scripts['https://source.test/one.js']
      const retryWorkDir = makeWorkDir()
      const retryManager = new LxSourceManager({
        configs: createLxSourceConfigs([flakyUrl]),
        workDir: retryWorkDir,
        downloadSource: async (url) => {
          flakyAttempts += 1
          if (flakyAttempts === 1) throw new Error('temporary network failure')
          return scripts[url]
        }
      })
      try {
        retryManager.start()
        await retryManager.waitForInitialLoad()
        expect(await retryManager.resolveTrackUrl('netease', '100', 'exhigh')).toBeUndefined()
        retryManager.setGlobalSources([flakyUrl])
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const recovered = await retryManager.resolveTrackUrl('netease', '100', 'exhigh')
          if (recovered?.url === 'https://audio.test/one.mp3') break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect((await retryManager.resolveTrackUrl('netease', '100', 'exhigh'))?.url).toBe('https://audio.test/one.mp3')
      } finally {
        await retryManager.stop()
        fs.rmSync(retryWorkDir, { recursive: true, force: true })
      }
    } finally {
      await manager.stop()
      fs.rmSync(workDir, { recursive: true, force: true })
    }
  })
})
