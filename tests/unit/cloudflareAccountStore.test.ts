import { test, expect } from '@jest/globals';
import { DatabaseSync } from 'node:sqlite';
import { DurableObjectAccountStore } from '../../cloudflare/account-store';
import { DurableObjectPropertyStore } from '../../cloudflare/property-store';

test('Cloudflare deletion removes only the selected account from durable SQLite', () => {
  const database = new DatabaseSync(':memory:');
  const store = new DurableObjectAccountStore({ exec(query: string, ...bindings: any[]) {
    if (query.includes('CREATE TABLE')) { database.exec(query); return []; }
    return database.prepare(query).all(...bindings) as Record<string, unknown>[];
  } });
  store.insert({ platform: 'netease', api_access_key: 'first', cookie: 'secret', deviceState: 'device' });
  store.insert({ platform: 'qq', api_access_key: 'second' });
  store.delete('first');
  expect(store.list().map(account => account.api_access_key)).toEqual(['second']);
  store.delete('second');
  expect(store.list()).toEqual([]);
  database.close();
});

test('Cloudflare removes the legacy Kugou cache column while preserving accounts and credential updates', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT, name TEXT, cookie TEXT, api_access_key TEXT,
    stateless TEXT, use_luoxue TEXT, lx_source TEXT, deviceId TEXT, device_state TEXT, kugou_state TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`);
  database.prepare('INSERT INTO accounts (platform, api_access_key, cookie, kugou_state) VALUES (?, ?, ?, ?)')
    .run('kugou', 'kugou', 'userid=1', JSON.stringify({ userId: '1', likedPlaylistId: '42' }));
  const sql = { exec(query: string, ...bindings: any[]) {
    if (/CREATE TABLE|ALTER TABLE/.test(query)) { database.exec(query); return []; }
    return database.prepare(query).all(...bindings) as Record<string, unknown>[];
  } };
  const store = new DurableObjectAccountStore(sql);
  expect(database.prepare('PRAGMA table_info(accounts)').all().map(column => column.name)).not.toContain('kugou_state');
  store.insert({ platform: 'qq', api_access_key: 'qq' });
  store.update('kugou', { cookie: 'userid=1; token=new' });
  expect(new DurableObjectAccountStore(sql).list()[0]).toMatchObject({ platform: 'kugou', cookie: 'userid=1; token=new' });
  expect(store.list()[0]).not.toHaveProperty('kugouState');
  expect(store.list()[1]).toMatchObject({ platform: 'qq', api_access_key: 'qq' });
  database.close();
});

test('Cloudflare DurableObjectPropertyStore seeds once from env and preserves database edits across restarts', () => {
  const database = new DatabaseSync(':memory:');
  const sql = { exec(query: string, ...bindings: any[]) {
    if (query.includes('CREATE TABLE')) { database.exec(query); return []; }
    return database.prepare(query).all(...bindings) as Record<string, unknown>[];
  } };

  const first = new DurableObjectPropertyStore(sql, { ALLOW_DOWNLOAD: 'true' });
  expect(first.get('allow_download')).toBe('true');
  expect(first.get('lx_source_urls')).toBe('');

  first.update({ allow_download: 'false' });
  expect(first.get('allow_download')).toBe('false');

  // Subsequent restarts ignore env and keep stored values, while syncing outdated descriptions.
  database.prepare('UPDATE properties SET description = ? WHERE key = ?').run('旧说明', 'allow_download');
  const reopened = new DurableObjectPropertyStore(sql, { ALLOW_DOWNLOAD: 'true' });
  expect(reopened.get('allow_download')).toBe('false');
  expect(reopened.list().find(item => item.key === 'allow_download')?.description).not.toBe('旧说明');
  expect(() => reopened.update({ unknown_key: '1' } as any)).toThrow('未注册');

  // Verify transactionSync wraps multi-key updates atomically (rolls back on mid-flight error).
  const transactional = new DurableObjectPropertyStore(sql, {}, (callback) => {
    database.exec('BEGIN IMMEDIATE');
    try {
      const out = callback();
      database.exec('COMMIT');
      return out;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  });
  expect(() => transactional.update({ allow_download: 'true', bad_key: '1' } as any)).toThrow('未注册');
  expect(transactional.get('allow_download')).toBe('false');
  database.close();
});
