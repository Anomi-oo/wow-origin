const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// Minimal DOM for executing the real page event handlers without sending SMS.
function page({ adminManagementEnabled = false, propertiesEnabled = false, pathname = '/login' } = {}) {
  const elements = new Map()
  function element(id, dataset = {}) {
    if (elements.has(id)) return elements.get(id)
    let currentId = id
    const classes = new Set()
    const el = {
      get id() { return currentId },
      set id(next) { currentId = next; if (next) elements.set(next, el) },
      open: false, focus() {},
      showModal() { this.open = true }, close() { this.open = false; this.handlers.close?.() },
      remove() { elements.delete(id) },
      dataset, value: '', textContent: '', disabled: false, handlers: {}, children: [],
      append(...children) { this.children.push(...children) },
      replaceChildren(...children) { this.children = children },
      classList: {
        add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
        toggle(c, on) { if (on) classes.add(c); else classes.delete(c) },
      },
      addEventListener(name, callback) { this.handlers[name] = callback },
      removeAttribute(name) { delete this[name] }, setAttribute(name, value) { this[name] = value },
      getAttribute(name) { return this[name] ?? null }, reportValidity: () => true,
    }
    elements.set(id, el)
    return el
  }
  const methods = ['qr', 'phone', 'cookie'].map(method => element(method, { method }))
  const platforms = ['qq', 'netease', 'ytmusic', 'kugou'].map(platform => element(platform, { platform }))
  const qrTypes = ['qq', 'wx', 'mobile'].map(qrType => element(`qr-${qrType}`, { qrType }))
  const steps = ['login-choose', 'login-verify', 'login-scan', 'account-config'].map(id => element(id));
  const document = {
    createElement: tag => element(`${tag}-${elements.size}`),
    getElementById: element, documentElement: element('document'), body: element('body'),
    querySelectorAll: selector => selector === '.login-step' ? steps : selector === '#login-methods button[data-method]' ? methods : selector === '#platform-switch button' ? platforms : selector === '#qq-qr-types button' ? qrTypes : selector === '#lx-source-list input' ? element('lx-source-list').children.map(row => row.children[0]) : [],
  }
  const fetch = jest.fn(async url => {
    if (url === '/login/api/cancel') return { ok: true, json: async () => ({ code: 200, data: null }) }
    if (url === '/app/api/status') return { ok: true, json: async () => ({ code: 200, data: { adminManagementEnabled, propertiesEnabled } }) }
    if (url === '/app/api/origin-qr' || url === '/login/api/start') return { ok: true, json: async () => ({ code: 200, data: { platform: 'qq', token: 'qr-token', qrImage: 'data:image/png;base64,test' } }) }
    throw new Error('Unexpected request')
  })
  const windowHandlers = {}
  const history = { pushState: jest.fn(), replaceState: jest.fn() }
  const location = { pathname, hash: '' }
  vm.runInNewContext(fs.readFileSync(path.join(process.cwd(), 'public/app.js'), 'utf8'), {
    document, fetch, window: { addEventListener(name, cb) { windowHandlers[name] = cb }, location: { origin: 'https://example.com' } }, location,
    history, setTimeout: jest.fn(), clearTimeout: jest.fn(),
    Date, URL,
  })
  element('phone-number').value = '13800000000'
  element('phone-country').value = '86'
  return { element, fetch, history, location, windowHandlers }
}

test('QQ CAPTCHA is embedded, allows immediate resend with same token, and clears after success', async () => {
  const { element, fetch } = page()
  await new Promise(setImmediate)
  element('phone').handlers.click()
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: {
    status: 'captcha', token: 'same-session', securityPath: '/login/api/phone/captcha?token=same-session', retryAfter: 0,
  } }) })
  await element('phone-send').handlers.click()
  expect(element('phone-send').disabled).toBe(false)
  expect(element('phone-send').textContent).not.toContain('秒')
  expect(element('phone-captcha').classList.contains('hidden')).toBe(false)
  expect(element('phone-captcha-frame').src).toBe('/login/api/phone/captcha?token=same-session')
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { status: 'sent', token: 'same-session', retryAfter: 60 } }) })
  await element('phone-send').handlers.click()
  expect(JSON.parse(fetch.mock.calls.at(-1)[1].body).token).toBe('same-session')
  expect(element('phone-send').disabled).toBe(true)
  expect(element('phone-captcha').classList.contains('hidden')).toBe(true)
  expect(element('phone-captcha-frame').src).toBeUndefined()
})

test('switching to NetEase keeps the phone option and clears a previous challenge', async () => {
  const { element } = page()
  await new Promise(setImmediate)
  element('phone').handlers.click()
  element('phone-captcha-frame').src = 'https://example.com/verify'
  element('netease').handlers.click()
  expect(element('phone-login-panel').classList.contains('hidden')).toBe(false)
  expect(element('phone-captcha-frame').src).toBeUndefined()
})

test('switching to YouTube Music opens Cookie login and hides other methods', async () => {
  const { element } = page()
  await new Promise(setImmediate)
  element('ytmusic').handlers.click()
  expect(element('cookie-login-panel').classList.contains('hidden')).toBe(false)
  expect(element('qr-login-panel').classList.contains('hidden')).toBe(true)
  expect(element('qr').classList.contains('hidden')).toBe(true)
  expect(element('phone').classList.contains('hidden')).toBe(true)
  expect(element('cookie').classList.contains('tab-active')).toBe(true)
  expect(element('ytmusic-cookie-help').classList.contains('hidden')).toBe(false)
})

test('desktop only allows the local CAPTCHA proxy frame', () => {
  const config = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'))
  expect(config.app.security.csp).toContain('frame-src http://127.0.0.1:*')
  expect(config.app.security.csp).not.toContain('frame-src https://c.y.qq.com')
  const html = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8')
  expect(html).toContain('<iframe id="phone-captcha-frame"')
  expect(html).toContain('sandbox="allow-scripts allow-forms"')
  expect(html).not.toContain('<a id="phone-captcha"')
  expect(html).toContain('<button data-method="phone" class="tab hidden"')
})

test('relogin title uses the configured name across methods and resets when creating an account', async () => {
  const { element, fetch } = page()
  await new Promise(setImmediate)
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: {
    platform: 'qq', apiAccessKey: 'account-key', name: '客厅 <音乐>', accountName: '平台昵称', lxSource: [],
  } }) })
  await element('verify-submit').handlers.click()
  element('account-name').value = '未保存的名称'
  await element('relogin').handlers.click()
  expect(element('login-title').textContent).toBe('重新登录账号 客厅 <音乐>')
  element('cookie').handlers.click()
  expect(element('login-title').textContent).toBe('重新登录账号 客厅 <音乐>')
  element('phone').handlers.click()
  expect(element('login-title').textContent).toBe('重新登录账号 客厅 <音乐>')
  element('choose-create').handlers.click()
  expect(element('login-title').textContent).toBe('登录账号')
  await new Promise(setImmediate)
})

async function openAccount(ui) {
  ui.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: {
    platform: 'netease', apiAccessKey: 'own-key', name: '个人账号', lxSource: [],
  } }) })
  await ui.element('verify-submit').handlers.click()
  await new Promise(setImmediate)
}

test('ordinary account key user can cancel then confirm account deletion without admin password', async () => {
  const ui = page()
  await new Promise(setImmediate)
  expect(ui.element('admin-mode').classList.contains('hidden')).toBe(true)
  await openAccount(ui)
  expect(ui.element('delete-account').classList.contains('hidden')).toBe(false)
  ui.element('delete-account').handlers.click()
  expect(ui.element('delete-dialog').open).toBe(true)
  ui.element('delete-cancel').handlers.click()
  expect(ui.fetch.mock.calls.some(([url]) => url === '/app/api/accounts/delete')).toBe(false)
  ui.element('delete-account').handlers.click()
  ui.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: null }) })
  await ui.element('delete-confirm').handlers.click()
  const [, options] = ui.fetch.mock.calls.find(([url]) => url === '/app/api/accounts/delete')
  expect(JSON.parse(options.body)).toEqual({ api_access_key: 'own-key' })
  expect(options.headers.Authorization).toBeUndefined()
  expect(ui.element('account-key').textContent).toBe('')
  expect(ui.element('account-origin-qr').src).toBeUndefined()
  expect(ui.element('delete-dialog').open).toBe(false)
})

test('admin modal handles incorrect key and only keeps successful credentials until exit', async () => {
  const ui = page({ adminManagementEnabled: true })
  await new Promise(setImmediate)
  expect(ui.element('admin-mode').classList.contains('hidden')).toBe(false)
  ui.element('admin-mode').handlers.click()
  ui.element('admin-password').value = 'bad'
  ui.fetch.mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ code: 401, message: '管理员密钥错误' }) })
  await ui.element('admin-form').handlers.submit({ preventDefault() {} })
  expect(ui.element('admin-error').textContent).toBe('管理员密钥错误')
  expect(ui.element('admin-dialog').open).toBe(true)
  ui.element('admin-password').value = 'secret'
  ui.fetch.mockResolvedValue({ ok: true, json: async () => ({ code: 200, data: [] }) })
  await ui.element('admin-form').handlers.submit({ preventDefault() {} })
  expect(ui.element('admin-mode').textContent).toBe('退出管理员模式')
  expect(ui.element('admin-password').value).toBe('')
  expect(ui.fetch.mock.calls.at(-1)[1].headers.Authorization).toBe('Bearer secret')
  ui.element('admin-mode').handlers.click()
  expect(ui.element('admin-mode').textContent).toBe('管理员模式')
  expect(ui.element('account-key').textContent).toBe('')
})


test('switching account keeps details visible and ignores stale responses', async () => {
  const ui = page({ adminManagementEnabled: true })
  await new Promise(setImmediate)
  const accounts = ['first', 'second', 'third'].map(key => ({ platform: 'netease', apiAccessKey: key, name: key, lxSource: [] }))
  const result = data => ({ ok: true, json: async () => ({ code: 200, data }) })
  const pending = new Map()
  ui.fetch.mockImplementation(async (url, options) => {
    if (url === '/app/api/accounts') return result(accounts)
    if (url === '/app/api/origin-qr') return result({ qrImage: 'test-qr' })
    if (url === '/login/api/verify-key') {
      const key = JSON.parse(options.body).api_access_key
      return new Promise(resolve => pending.set(key, resolve))
    }
    throw new Error('Unexpected request')
  })
  ui.element('admin-mode').handlers.click()
  ui.element('admin-password').value = 'secret'
  await ui.element('admin-form').handlers.submit({ preventDefault() {} })
  const clickAccount = index => ui.element('desktop-account-list').children[index].children[0].handlers.click()
  const first = clickAccount(0)
  pending.get('first')(result(accounts[0]))
  await first
  await new Promise(setImmediate)
  expect(ui.element('account-config').classList.contains('hidden')).toBe(false)
  expect(ui.element('login-choose').classList.contains('hidden')).toBe(true)

  const second = clickAccount(1)
  expect(ui.element('account-config').classList.contains('hidden')).toBe(false)
  expect(ui.element('login-choose').classList.contains('hidden')).toBe(true)
  expect(ui.element('account-key').textContent).toBe('first')
  expect(ui.element('account-config').getAttribute('aria-busy')).toBe('true')
  expect(ui.element('account-config').getAttribute('inert')).toBe('')
  const third = clickAccount(2)
  pending.get('second')(result(accounts[1]))
  await second
  expect(ui.element('account-key').textContent).toBe('first')
  pending.get('third')(result(accounts[2]))
  await third
  expect(ui.element('account-key').textContent).toBe('third')
  expect(ui.element('account-config').getAttribute('inert')).toBeNull()
  expect(ui.element('account-config').getAttribute('aria-busy')).toBeNull()
  expect(ui.element('login-choose').classList.contains('hidden')).toBe(true)

  const failed = clickAccount(1)
  pending.get('second')({ ok: false, status: 500, json: async () => ({ code: 500, message: '加载失败' }) })
  await failed
  expect(ui.element('account-key').textContent).toBe('third')
  expect(ui.element('account-config').getAttribute('inert')).toBeNull()
  expect(ui.element('login-error').textContent).toBe('加载失败')
})

test('QR method selection sends the type and cancels stale QR sessions', async () => {
  const ui = page()
  await new Promise(setImmediate)
  let resolveFirst
  const result = token => ({ ok: true, json: async () => ({ code: 200, data: { platform: 'qq', token, qrImage: token } }) })
  ui.fetch.mockImplementation(async (url, options) => {
    if (url === '/login/api/start') {
      if (JSON.parse(options.body).qrType === 'qq') return new Promise(resolve => { resolveFirst = resolve })
      return result(JSON.parse(options.body).qrType)
    }
    if (url === '/login/api/cancel') return { ok: true, json: async () => ({ code: 200 }) }
    throw new Error('Unexpected request')
  })
  ui.element('choose-create').handlers.click()
  ui.element('qr-wx').handlers.click()
  await new Promise(setImmediate)
  expect(ui.element('scan-message').textContent).toBe('请使用微信扫码')
  resolveFirst(result('stale-qq'))
  await new Promise(setImmediate)
  expect(ui.element('login-qr').src).toBe('wx')
  ui.element('qr-mobile').handlers.click()
  await new Promise(setImmediate)
  expect(ui.element('scan-message').textContent).toBe('请使用 QQ 音乐扫码')
  const cancelled = () => ui.fetch.mock.calls.filter(([url]) => url === '/login/api/cancel').map(([, options]) => JSON.parse(options.body).token)
  expect(cancelled()).toEqual(expect.arrayContaining(['stale-qq', 'wx']))
  ui.element('cookie').handlers.click()
  expect(cancelled()).toContain('mobile')
  expect(ui.element('qq-qr-types').classList.contains('hidden')).toBe(false)
  expect(ui.element('qr').classList.contains('hidden')).toBe(false)
  expect(ui.element('cookie').classList.contains('tab-active')).toBe(true)
  expect(ui.element('qr-mobile').classList.contains('btn-active')).toBe(false)
  ui.element('qr-mobile').handlers.click()
  await new Promise(setImmediate)
  expect(ui.element('qr-mobile').classList.contains('btn-active')).toBe(true)
  expect(ui.element('qr-login-panel').classList.contains('hidden')).toBe(false)
  ui.element('scan-back').handlers.click()
  ui.element('netease').handlers.click()
  expect(ui.element('qq-qr-types').classList.contains('hidden')).toBe(true)
})


test('Kugou exposes SMS login with mainland country code and hides it on other platforms', async () => {
  const { element } = page();
  await new Promise(setImmediate);
  element('kugou').handlers.click();
  expect(element('phone').classList.contains('hidden')).toBe(false);
  expect(element('phone-country').disabled).toBe(true);
  expect(element('phone-country').value).toBe('86');
  element('netease').handlers.click();
  expect(element('phone').classList.contains('hidden')).toBe(true);
  expect(element('phone-country').disabled).toBe(false);
});

test('Kugou account settings allow enabling LX and submit account source URLs', async () => {
  const { element, fetch } = page();
  await new Promise(setImmediate);
  const account = { platform: 'kugou', apiAccessKey: 'kugou-key', name: '酷狗', useLuoxue: false, lxSource: ['https://source.test/kg.js'] };
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: account }) });
  await element('verify-submit').handlers.click();
  expect(element('account-luoxue').disabled).toBe(false);
  expect(element('account-lx-source-settings').classList.contains('hidden')).toBe(false);
  element('account-luoxue').checked = true;
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { ...account, useLuoxue: true } }) });
  await element('save-config').handlers.click();
  const [, options] = fetch.mock.calls.find(([url]) => url === '/login/api/account/config');
  expect(JSON.parse(options.body)).toMatchObject({ api_access_key: 'kugou-key', useLuoxue: true, lxSource: account.lxSource });
});

test('Kugou edition switching cancels the old QR and sends the chosen edition for QR and SMS', async () => {
  const { element, fetch } = page();
  await new Promise(setImmediate);
  fetch.mockImplementation(async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === '/login/api/cancel') return { ok: true, json: async () => ({ code: 200 }) };
    if (url === '/login/api/start') return { ok: true, json: async () => ({ code: 200, data: { platform: 'kugou', token: `qr-${body.kugouEdition}`, qrImage: 'image' } }) };
    if (url === '/login/api/phone/send') return { ok: true, json: async () => ({ code: 200, data: { status: 'sent', token: 'sms', retryAfter: 0 } }) };
    throw new Error('Unexpected request');
  });
  element('choose-create').handlers.click();
  element('kugou').handlers.click();
  await new Promise(setImmediate);
  expect(element('kugou-edition-field').classList.contains('hidden')).toBe(false);
  expect(element('kugou-edition').value).toBe('standard');
  element('kugou-edition').value = 'lite';
  element('kugou-edition').handlers.change();
  await new Promise(setImmediate);
  expect(element('scan-message').textContent).toBe('请使用酷狗概念版扫码');
  expect(fetch.mock.calls.filter(([url]) => url === '/login/api/start').at(-1)[1].body).toContain('"kugouEdition":"lite"');
  expect(fetch.mock.calls.some(([url, options]) => url === '/login/api/cancel' && JSON.parse(options.body).token === 'qr-standard')).toBe(true);
  element('phone').handlers.click();
  await element('phone-send').handlers.click();
  const sent = fetch.mock.calls.find(([url]) => url === '/login/api/phone/send');
  expect(JSON.parse(sent[1].body).kugouEdition).toBe('lite');
});

test('relogin displays and locks the saved concept edition', async () => {
  const { element, fetch } = page();
  await new Promise(setImmediate);
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, data: { platform: 'kugou', kugouEdition: 'lite', apiAccessKey: 'key', name: '概念版账号' } }) });
  await element('verify-submit').handlers.click();
  expect(element('account-platform').textContent).toContain('概念版');
  element('relogin').handlers.click();
  expect(element('kugou-edition').value).toBe('lite');
  expect(element('kugou-edition').disabled).toBe(true);
  const qr = fetch.mock.calls.filter(([url]) => url === '/login/api/start').at(-1);
  expect(JSON.parse(qr[1].body)).toMatchObject({ mode: 'update', kugouEdition: 'lite', api_access_key: 'key' });
});

test('admin settings page loads properties, edits allow_download and lx_source_urls, and omits read-only items on Cloudflare', async () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8');
  expect(html).not.toContain('id="mobile-nav-settings"');
  expect(html).not.toContain('id="reload-properties"');
  expect(html).toMatch(/<button id="save-properties"[^>]*disabled/);

  const ui = page({ adminManagementEnabled: true, propertiesEnabled: true, pathname: '/settings' });
  await new Promise(setImmediate);
  // Visiting /settings while logged out prompts for admin password immediately
  expect(ui.element('admin-dialog').open).toBe(true);
  expect(ui.element('nav-settings').classList.contains('hidden')).toBe(true);
  expect(ui.element('mobile-settings-entry').classList.contains('hidden')).toBe(true);

  let serverProperties = [
    { key: 'allow_download', label: '允许离线下载', value: 'false', description: '允许下载', type: 'boolean', editable: true },
    { key: 'lx_source_urls', label: '全局洛雪源', value: 'https://source.test/one.js', description: '洛雪源', type: 'url_list', editable: true }
  ];
  ui.fetch.mockImplementation(async (url, options = {}) => {
    if (url === '/app/api/accounts') return { ok: true, json: async () => ({ code: 200, data: [] }) };
    if (url === '/app/api/properties' && (!options.method || options.method === 'GET')) {
      return { ok: true, json: async () => ({ code: 200, data: serverProperties }) };
    }
    if (url === '/app/api/properties' && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      serverProperties = serverProperties.map((item) => (
        item.key in body.properties ? { ...item, value: body.properties[item.key] } : item
      ));
      return { ok: true, json: async () => ({ code: 200, data: serverProperties }) };
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  ui.element('admin-password').value = 'admin-secret';
  await ui.element('admin-form').handlers.submit({ preventDefault() {} });
  await new Promise(setImmediate);

  // Entering from /settings does not push a duplicate /settings history entry
  expect(ui.history.pushState).not.toHaveBeenCalledWith({}, '', '/settings');
  expect(ui.element('nav-settings').classList.contains('hidden')).toBe(false);
  expect(ui.element('mobile-settings-entry').classList.contains('hidden')).toBe(false);
  expect(ui.element('settings-page').classList.contains('hidden')).toBe(false);
  expect(ui.element('property-input-allow_download').checked).toBe(false);
  expect(ui.element('property-sources-lx_source_urls').children[0].children[0].value).toBe('https://source.test/one.js');

  ui.element('property-input-allow_download').checked = true;
  ui.element('property-add-lx_source_urls').handlers.click();
  ui.element('property-sources-lx_source_urls').children[1].children[0].value = 'https://source.test/two.js';
  await ui.element('save-properties').handlers.click();

  const [, saveOptions] = ui.fetch.mock.calls.find(([url, opts]) => url === '/app/api/properties' && opts?.method === 'PUT');
  expect(saveOptions.headers.Authorization).toBe('Bearer admin-secret');
  expect(JSON.parse(saveOptions.body)).toEqual({
    properties: {
      allow_download: 'true',
      lx_source_urls: 'https://source.test/one.js\nhttps://source.test/two.js'
    }
  });
  expect(ui.element('properties-message').textContent).toContain('配置已保存');

  // Cloudflare read-only mode for lx_source_urls
  serverProperties = [
    { key: 'allow_download', label: '允许离线下载', value: 'true', description: '允许下载', type: 'boolean', editable: true },
    { key: 'lx_source_urls', label: '全局洛雪源', value: '', description: '洛雪源', type: 'url_list', editable: false, disabledReason: 'Cloudflare 端仅支持构建时通过 CF_LX_SOURCE_URL 打包' }
  ];
  ui.element('nav-settings').handlers.click();
  await new Promise(setImmediate);
  expect(ui.element('property-disabled-lx_source_urls').textContent).toContain('CF_LX_SOURCE_URL');
  expect(ui.element('property-sources-lx_source_urls').children[0].children[0].disabled).toBe(true);
  ui.element('property-input-allow_download').checked = false;
  await ui.element('save-properties').handlers.click();
  const [, cfSaveOptions] = ui.fetch.mock.calls.filter(([url, opts]) => url === '/app/api/properties' && opts?.method === 'PUT').at(-1);
  expect(JSON.parse(cfSaveOptions.body)).toEqual({ properties: { allow_download: 'false' } });

  // Exiting admin mode leaves settings page, disables save button, and hides settings nav
  ui.element('admin-mode').handlers.click();
  expect(ui.element('nav-settings').classList.contains('hidden')).toBe(true);
  expect(ui.element('mobile-settings-entry').classList.contains('hidden')).toBe(true);
  expect(ui.element('save-properties').disabled).toBe(true);
  expect(ui.element('settings-page').classList.contains('hidden')).toBe(true);
  expect(ui.element('login-page').classList.contains('hidden')).toBe(false);

  // Browser Back (popstate) to /settings while logged out prompts modal, and canceling normalizes URL to /login
  ui.location.pathname = '/settings';
  ui.windowHandlers.popstate();
  expect(ui.element('admin-dialog').open).toBe(true);
  ui.element('admin-cancel').handlers.click();
  expect(ui.history.replaceState).toHaveBeenCalledWith({}, '', '/login');
});
