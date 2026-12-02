import { LX_SOURCE_ENV_KEYS } from '../lx-resource/types';
import { BadRequestError } from '../errors';

export type PropertyKey = 'allow_download' | 'lx_source_urls';
export type PropertyValueType = 'boolean' | 'url_list';

export type PropertyEnvSource = Readonly<Record<string, string | undefined>>;

export interface StoredProperty {
  key: PropertyKey;
  value: string;
  description: string;
  createdAt?: string;
  updatedAt?: string;
}

export type StoredPropertyRow = {
  key: string;
  value: string;
  description: string;
  created_at?: string;
  updated_at?: string;
};

export interface PropertyValueReader {
  get(key: PropertyKey): string | undefined;
}

export interface PropertyRuntimeContext {
  cloudflare?: boolean;
}

export interface PropertyEditability {
  editable: boolean;
  reason?: string;
}

export interface PropertyDefinition {
  readonly key: PropertyKey;
  readonly label: string;
  readonly description: string;
  readonly type: PropertyValueType;
  readonly defaultValue: string;
  seedValue(env: PropertyEnvSource): string;
  normalize(raw: unknown): string;
  getEditability?(context: PropertyRuntimeContext): PropertyEditability;
}

export interface PropertyItemView {
  key: PropertyKey;
  label: string;
  value: string;
  description: string;
  type: PropertyValueType;
  editable: boolean;
  disabledReason?: string;
}

export const MAX_PROPERTY_VALUE_LENGTH = 4096;
export const MAX_GLOBAL_LX_SOURCES = 10;

export const PROPERTY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS properties (
    key VARCHAR(128) PRIMARY KEY,
    value VARCHAR(4096) NOT NULL DEFAULT '',
    description VARCHAR(512) NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`;

function isValidHttpSourceUrl(value: string): boolean {
  if (!value || value.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeBooleanProperty(key: string, raw: unknown): string {
  if (raw === true || raw === 'true') return 'true';
  if (raw === false || raw === 'false') return 'false';
  throw new BadRequestError(`${key} 的值必须是 true 或 false`);
}

function normalizeUrlListLines(lines: readonly string[], strict: boolean): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of lines) {
    const url = item.trim();
    if (!url) continue;
    if (!isValidHttpSourceUrl(url)) {
      if (strict) throw new BadRequestError('全局洛雪源包含无效的 HTTP/HTTPS 地址');
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    if (strict && result.length >= MAX_GLOBAL_LX_SOURCES) {
      throw new BadRequestError(`全局洛雪源最多配置 ${MAX_GLOBAL_LX_SOURCES} 个地址`);
    }
    if (result.length < MAX_GLOBAL_LX_SOURCES) {
      result.push(url);
    }
  }
  return result;
}

function normalizeLxSourceUrlsProperty(raw: unknown): string {
  let rawLines: string[];
  if (typeof raw === 'string') {
    rawLines = raw.split(/\r?\n/);
  } else if (Array.isArray(raw)) {
    if (raw.some((item) => typeof item !== 'string')) {
      throw new BadRequestError('全局洛雪源地址必须是字符串');
    }
    rawLines = raw as string[];
  } else {
    throw new BadRequestError('lx_source_urls 的值必须是字符串或地址数组');
  }

  const normalized = normalizeUrlListLines(rawLines, true).join('\n');
  if (normalized.length > MAX_PROPERTY_VALUE_LENGTH) {
    throw new BadRequestError('全局洛雪源总长度超出限制');
  }
  return normalized;
}

export const PROPERTY_DEFINITIONS: readonly PropertyDefinition[] = [
  {
    key: 'allow_download',
    label: '允许离线下载',
    description: '开启后允许 Aduoer 客户端离线缓存歌曲，在线播放不受影响。',
    type: 'boolean',
    defaultValue: 'true',
    seedValue(env) {
      return env.ALLOW_DOWNLOAD === 'false' ? 'false' : 'true';
    },
    normalize(raw) {
      return normalizeBooleanProperty('allow_download', raw);
    }
  },
  {
    key: 'lx_source_urls',
    label: '全局洛雪源',
    description: '全局洛雪自定义音源脚本地址列表（最多 10 个，按顺序降级调用；账号洛雪源优先于全局源）。',
    type: 'url_list',
    defaultValue: '',
    seedValue(env) {
      const urls = normalizeUrlListLines(
        LX_SOURCE_ENV_KEYS.map((envKey) => env[envKey] ?? ''),
        false
      );
      const joined = urls.join('\n');
      return joined.length <= MAX_PROPERTY_VALUE_LENGTH ? joined : '';
    },
    normalize(raw) {
      return normalizeLxSourceUrlsProperty(raw);
    },
    getEditability(context) {
      if (context.cloudflare) {
        return {
          editable: false,
          reason: 'Cloudflare 端仅支持构建时通过 CF_LX_SOURCE_URL 打包'
        };
      }
      return { editable: true };
    }
  }
];

export const PROPERTY_DEFINITIONS_BY_KEY: ReadonlyMap<string, PropertyDefinition> = new Map(
  PROPERTY_DEFINITIONS.map((definition) => [definition.key, definition])
);

export function isRegisteredPropertyKey(key: string): key is PropertyKey {
  return PROPERTY_DEFINITIONS_BY_KEY.has(key);
}

export function rowToStoredProperty(row: StoredPropertyRow): StoredProperty | null {
  if (!isRegisteredPropertyKey(row.key)) return null;
  return {
    key: row.key,
    value: String(row.value ?? ''),
    description: String(row.description ?? ''),
    ...(row.created_at ? { createdAt: String(row.created_at) } : {}),
    ...(row.updated_at ? { updatedAt: String(row.updated_at) } : {})
  };
}

export function orderStoredProperties(rows: readonly StoredPropertyRow[]): StoredProperty[] {
  const byKey = new Map<PropertyKey, StoredProperty>();
  for (const row of rows) {
    const parsed = rowToStoredProperty(row);
    if (parsed) byKey.set(parsed.key, parsed);
  }
  return PROPERTY_DEFINITIONS
    .map((definition) => byKey.get(definition.key))
    .filter((item): item is StoredProperty => Boolean(item));
}

export function readAllowDownload(store: PropertyValueReader): boolean {
  const value = store.get('allow_download');
  return value === undefined ? true : value === 'true';
}

export function readGlobalLxSourceUrls(store: PropertyValueReader): string[] {
  const value = store.get('lx_source_urls');
  if (!value) return [];
  return normalizeUrlListLines(value.split(/\r?\n/), false);
}

export function buildPropertyViews(
  stored: readonly StoredProperty[],
  context: PropertyRuntimeContext = {}
): PropertyItemView[] {
  const byKey = new Map(stored.map((item) => [item.key, item]));
  return PROPERTY_DEFINITIONS.map((definition) => {
    const row = byKey.get(definition.key);
    const editability = definition.getEditability?.(context) ?? { editable: true };
    return {
      key: definition.key,
      label: definition.label,
      value: row ? row.value : definition.defaultValue,
      description: row?.description || definition.description,
      type: definition.type,
      editable: editability.editable,
      ...(editability.reason ? { disabledReason: editability.reason } : {})
    };
  });
}

export function normalizePropertyUpdates(
  input: unknown,
  context: PropertyRuntimeContext = {}
): Partial<Record<PropertyKey, string>> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestError('配置更新参数必须是对象');
  }

  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) {
    throw new BadRequestError('未提供需要保存的配置项');
  }

  const normalized: Partial<Record<PropertyKey, string>> = {};
  for (const [rawKey, rawValue] of entries) {
    const definition = PROPERTY_DEFINITIONS_BY_KEY.get(rawKey);
    if (!definition) {
      throw new BadRequestError(`不支持的配置项: ${rawKey}`);
    }
    const editability = definition.getEditability?.(context) ?? { editable: true };
    if (!editability.editable) {
      throw new BadRequestError(editability.reason || `当前运行环境不支持修改配置项: ${rawKey}`);
    }
    normalized[definition.key] = definition.normalize(rawValue);
  }
  return normalized;
}
