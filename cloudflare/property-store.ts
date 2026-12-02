import type { PropertyEnvSource, PropertyKey, PropertyStore, StoredProperty, StoredPropertyRow } from '../src/storage';
import {
  PROPERTY_DEFINITIONS,
  PROPERTY_SCHEMA_SQL,
  isRegisteredPropertyKey,
  orderStoredProperties
} from '../src/storage/sqlitePropertySchema';
import { sqlRows, type SqlStorage } from './account-store';

export type TransactionRunner = <T>(callback: () => T) => T;

/** PropertyStore backed by the SQLite database embedded in one Durable Object. */
export class DurableObjectPropertyStore implements PropertyStore {
  readonly location = 'cloudflare:durable-object-sqlite';

  constructor(
    private readonly sql: SqlStorage,
    env: PropertyEnvSource = {},
    private readonly transactionSync: TransactionRunner = (callback) => callback()
  ) {
    this.transactionSync(() => {
      this.sql.exec(PROPERTY_SCHEMA_SQL);
      for (const definition of PROPERTY_DEFINITIONS) {
        const existing = sqlRows<StoredPropertyRow>(
          this.sql.exec('SELECT key, value, description FROM properties WHERE key = ?', definition.key)
        )[0];
        if (!existing) {
          this.sql.exec(
            'INSERT INTO properties (key, value, description) VALUES (?, ?, ?)',
            definition.key,
            definition.seedValue(env),
            definition.description
          );
        } else if (existing.description !== definition.description) {
          this.sql.exec(
            'UPDATE properties SET description = ? WHERE key = ?',
            definition.description,
            definition.key
          );
        }
      }
    });
  }

  list(): StoredProperty[] {
    return orderStoredProperties(
      sqlRows<StoredPropertyRow>(
        this.sql.exec('SELECT key, value, description, created_at, updated_at FROM properties')
      )
    );
  }

  get(key: PropertyKey): string | undefined {
    if (!isRegisteredPropertyKey(key)) return undefined;
    const row = sqlRows<{ value?: unknown }>(
      this.sql.exec('SELECT value FROM properties WHERE key = ?', key)
    )[0];
    return row?.value === undefined || row?.value === null ? undefined : String(row.value);
  }

  update(changes: Partial<Record<PropertyKey, string>>): void {
    const entries = Object.entries(changes) as Array<[string, string | undefined]>;
    if (entries.length === 0) return;

    this.transactionSync(() => {
      for (const [key, value] of entries) {
        if (!isRegisteredPropertyKey(key) || typeof value !== 'string') {
          throw new Error(`未注册或无效的配置项: ${key}`);
        }
        const existing = sqlRows<{ key: string }>(
          this.sql.exec('SELECT key FROM properties WHERE key = ?', key)
        )[0];
        if (!existing) {
          throw new Error(`Cloudflare SQLite 中未找到预注册配置项: ${key}`);
        }
        this.sql.exec(
          'UPDATE properties SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE key = ?',
          value,
          key
        );
      }
    });
  }
}
