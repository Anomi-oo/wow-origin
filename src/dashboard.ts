const log = require('../core/Logger').createConsole({ component: 'accounts' });

import { kugouEdition } from './kugouState';
import os from 'node:os';
import { createHash, timingSafeEqual } from 'node:crypto';
import { deleteAccount } from './accounts';
import { BadRequestError } from './errors';
import type { AccountStore, PropertyStore } from './storage';
import { buildPropertyViews, normalizePropertyUpdates } from './storage/sqlitePropertySchema';
import type { Request, Response, Router } from 'express';
import express from 'express';
import type { AccountSessionRegistry } from './accounts';
import { qrCodeDataUrl } from './qr';

const platformFactory = require('../platforms/PlatformFactory');

export interface DashboardAddress {
  ip: string;
  host: string;
  payload: string;
  addUrl: string;
  qrImage: string;
  isLoopback: boolean;
}

function isPrivateIpv4(ip: string): boolean {
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value))) return false;
  return octets[0] === 10
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168);
}

export function listLanIpv4Addresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const addresses: Array<{ ip: string; private: boolean; interfaceName: string }> = [];
  Object.entries(interfaces).forEach(([interfaceName, records]) => {
    (records ?? []).forEach((record) => {
      if (record.family !== 'IPv4') return;
      if (record.internal || record.address.startsWith('169.254.')) return;
      addresses.push({ ip: record.address, private: isPrivateIpv4(record.address), interfaceName });
    });
  });
  addresses.sort((left, right) => {
    if (left.private !== right.private) return left.private ? -1 : 1;
    return left.interfaceName.localeCompare(right.interfaceName) || left.ip.localeCompare(right.ip);
  });
  return [...new Set(addresses.map(({ ip }) => ip))];
}

export function createOriginAddPayload(
  host: string,
  token: string = '',
  name: string = ''
): { payload: string; addUrl: string } {
  const payload = `type=wow&host=${host}&token=${token}&name=${name}`;
  const auth = Buffer.from(payload, 'utf8').toString('base64url');
  return { payload, addUrl: `aduoer://origin/add?auth=${auth}` };
}

function browserEndpoint(req: Request): { ip: string; port: number } {
  const raw = String(req.headers.host || '').trim();
  const fallbackPort = Number(req.socket.localPort || process.env.PORT || 3000);
  if (!raw) return { ip: '127.0.0.1', port: fallbackPort };
  if (raw.startsWith('[')) {
    const closingBracket = raw.indexOf(']');
    if (closingBracket > 0) {
      const externalPort = Number(raw.slice(closingBracket + 1).match(/^:(\d+)$/)?.[1]);
      return {
        ip: raw.slice(1, closingBracket),
        port: externalPort > 0 && externalPort <= 65535 ? externalPort : fallbackPort
      };
    }
  }
  const hostAndPort = raw.match(/^(.*):(\d+)$/);
  const externalPort = Number(hostAndPort?.[2]);
  return {
    ip: hostAndPort?.[1] || raw,
    port: externalPort > 0 && externalPort <= 65535 ? externalPort : fallbackPort
  };
}

export function createDashboardRouter(options: {
  registry?: AccountSessionRegistry;
  cloudflare?: boolean;
  edgeone?: boolean;
  adminManagementPassword?: string;
  accountStore?: AccountStore;
  propertyStore?: PropertyStore;
  onAccountsChanged?: () => void;
  onPropertiesChanged?: () => void;
} = {}): Router {
  const router = express.Router();

  const password = options.adminManagementPassword ?? '';
  const enabled = password.trim().length > 0;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const authorize: express.RequestHandler = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.WOW_DESKTOP === '1') { next(); return; }
    if (!enabled) { res.status(404).json({ code: 404, message: '管理员模式未启用', data: null }); return; }
    const token = /^Bearer (.+)$/.exec(req.header('Authorization') || '')?.[1] || '';
    if (!timingSafeEqual(digest(token), digest(password))) {
      res.status(401).json({ code: 401, message: '管理员密钥错误', data: null }); return;
    }
    next();
  };
  router.post('/accounts/delete', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const key = req.body?.api_access_key;
    if (typeof key !== 'string' || !key) { res.status(400).json({ code: 400, message: '缺少账号密钥' }); return; }
    if (!options.registry?.byAccessKey.has(key) || !options.accountStore) {
      res.status(404).json({ code: 404, message: '账号不存在' }); return;
    }
    try {
      const session = options.registry.byAccessKey.get(key)!;
      if (session.platform === 'qq' || session.platform === 'netease') {
        const platform = session.platform === 'qq' ? 'qqmusic' : 'netease';
        const name = session.platform === 'qq' ? 'QQ 音乐' : '网易云音乐';
        try {
          const cookies = Object.fromEntries(session.cookie.split(';').flatMap((part) => {
            const index = part.indexOf('=');
            return index > 0 ? [[part.slice(0, index).trim(), part.slice(index + 1).trim()]] : [];
          }));
          const result = await platformFactory.getPlatform(platform).callModule('login/logout', {
            query: { ...cookies, ...(session.platform === 'qq' ? { qq_android_identity: session.deviceState } : {}), platform, timestamp: Date.now() },
            body: {}, ip: 'account-delete', connection: { remoteAddress: 'account-delete' }
          });
          if (result?.code !== 200 || Number(result.body?.code) !== 200) {
            log.warn(`[accounts] ${name}退出登录失败，继续删除账号`, { code: result?.code, diagnostics: result?.diagnostics });
          }
        } catch (error) {
          log.warn(`[accounts] ${name}退出登录请求异常，继续删除账号`, {
            name: (error as Error)?.name, code: (error as { code?: string })?.code
          });
        }
      }
      if (options.registry.byAccessKey.has(key)) {
        deleteAccount(key, options.registry, options.accountStore);
        options.onAccountsChanged?.();
      }
      res.json({ code: 200, data: null });
    } catch (error) { next(error); }
  });
  router.get('/accounts', authorize, (_req: Request, res: Response) => {
    if (!options.registry) { res.status(404).json({ code: 404, message: '账号列表不可用' }); return; }
    res.json({
      code: 200,
      data: options.registry.sessions.map((session) => ({
        platform: session.platform,
        ...(session.platform === 'kugou' ? { kugouEdition: kugouEdition(session.cookie) } : {}),
        name: session.name,
        apiAccessKey: session.apiAccessKey
      }))
    });
  });

  router.get('/properties', authorize, (_req: Request, res: Response) => {
    if (!options.propertyStore) {
      res.status(404).json({ code: 404, message: '当前运行环境不支持配置管理', data: null });
      return;
    }
    res.json({
      code: 200,
      data: buildPropertyViews(options.propertyStore.list(), { cloudflare: options.cloudflare })
    });
  });

  router.put('/properties', authorize, (req: Request, res: Response, next) => {
    if (!options.propertyStore) {
      res.status(404).json({ code: 404, message: '当前运行环境不支持配置管理', data: null });
      return;
    }
    try {
      const body = req.body;
      if (
        !body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some((key) => key !== 'properties')
        || !('properties' in body)
      ) {
        res.status(400).json({ code: 400, message: '请求体格式无效，请传入 properties 对象', data: null });
        return;
      }
      const normalized = normalizePropertyUpdates(body.properties, { cloudflare: options.cloudflare });
      options.propertyStore.update(normalized);
      options.onPropertiesChanged?.();
      res.json({
        code: 200,
        data: buildPropertyViews(options.propertyStore.list(), { cloudflare: options.cloudflare })
      });
    } catch (error) {
      if (error instanceof BadRequestError) {
        res.status(400).json({ code: 400, message: error.message, data: null });
        return;
      }
      next(error);
    }
  });

  router.post('/origin-qr', async (req: Request, res: Response, next) => {
    try {
      const host = typeof req.body?.host === 'string' ? req.body.host.trim() : '';
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      let parsedHost: URL;
      try {
        parsedHost = new URL(host);
      } catch {
        res.status(400).json({ code: 400, message: '源地址无效' });
        return;
      }
      if (!['http:', 'https:'].includes(parsedHost.protocol) || host.length > 2048 || token.length > 256 || name.length > 100) {
        res.status(400).json({ code: 400, message: '二维码内容无效' });
        return;
      }
      const { payload, addUrl } = createOriginAddPayload(host, token, name);
      const qrImage = qrCodeDataUrl(addUrl);
      res.json({ code: 200, data: { payload, addUrl, qrImage } });
    } catch (error) {
      next(error);
    }
  });

  router.get('/status', async (req: Request, res: Response, next) => {
    try {
      const desktop = process.env.WOW_DESKTOP === '1';
      const browser = browserEndpoint(req);
      const port = desktop
        ? Number(req.socket.localPort || process.env.PORT || 3000)
        : browser.port;
      const lanAddresses = desktop ? listLanIpv4Addresses() : [browser.ip];
      const ips = lanAddresses.length > 0 ? lanAddresses : ['127.0.0.1'];
      const addresses: DashboardAddress[] = await Promise.all(ips.map(async (ip) => {
        const renderedIp = ip.includes(':') ? `[${ip}]` : ip;
        const host = options.cloudflare || options.edgeone
          ? `https://${req.headers.host || renderedIp}`
          : `http://${renderedIp}:${port}`;
        const { payload, addUrl } = createOriginAddPayload(host);
        return {
          ip,
          host,
          payload,
          addUrl,
          qrImage: qrCodeDataUrl(addUrl),
          isLoopback: ip === '127.0.0.1' || ip === 'localhost'
        };
      }));

      res.json({
        code: 200,
        data: {
          status: 'running',
          adminManagementEnabled: enabled,
          propertiesEnabled: Boolean(options.propertyStore),
          runtime: options.cloudflare ? 'cloudflare' : options.edgeone ? 'edgeone' : desktop ? 'desktop' : 'node',
          accountLxSources: !options.cloudflare && !options.edgeone,
          port,
          preferredIp: addresses[0].ip,
          addresses
        }
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
