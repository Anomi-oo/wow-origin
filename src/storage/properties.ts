import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { sqliteAccountsFilePath } from './accounts';
import {
  PROPERTY_DEFINITIONS,
  PROPERTY_SCHEMA_SQL,
  isRegisteredPropertyKey,
  orderStoredProperties,
  type PropertyEnvSource,
  type PropertyKey,
  type StoredProperty,
  type StoredPropertyRow
} from './sqlitePropertySchema';

export interface PropertyStore {
  readonly location: string;
  list(): StoredProperty[];
  get(key: PropertyKey): string | undefined;
  update(changes: Partial<Record<PropertyKey, string>>): void;
}

export class SqlitePropertyStore implements PropertyStore {
  readonly location: string;
  private readonly database: DatabaseSync;
  private readonly ownsDatabase: boolean;

  constructor(
    workDirOrOptions:
      | string
      | { database: DatabaseSync; location: string; env?: PropertyEnvSource } = process.cwd(),
    env: PropertyEnvSource = process.env
  ) {
    if (typeof workDirOrOptions === 'string') {
      this.location = sqliteAccountsFilePath(workDirOrOptions);
      fs.mkdirSync(path.dirname(this.location), { recursive: true });
      const { DatabaseSync: SqliteDatabase } = require('node:sqlite') as typeof import('node:sqlite');
      this.database = new SqliteDatabase(this.location);
      this.database.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      this.ownsDatabase = true;
      this.seedRegisteredProperties(env);
    } else {
      this.location = workDirOrOptions.location;
      this.database = workDirOrOptions.database;
      this.ownsDatabase = false;
      this.seedRegisteredProperties(workDirOrOptions.env ?? env);
    }
  }

  static fromDatabase(
    database: DatabaseSync,
    location: string,
    env: PropertyEnvSource = process.env
  ): SqlitePropertyStore {
    return new SqlitePropertyStore({ database, location, env });
  }

  list(): StoredProperty[] {
    const rows = this.database.prepare(`
      SELECT key, value, description, created_at, updated_at
      FROM properties
    `).all() as unknown as StoredPropertyRow[];
    return orderStoredProperties(rows);
  }

  get(key: PropertyKey): string | undefined {
    if (!isRegisteredPropertyKey(key)) return undefined;
    const row = this.database.prepare('SELECT value FROM properties WHERE key = ?').get(key) as
      | { value?: unknown }
      | undefined;
    return row?.value === undefined || row?.value === null ? undefined : String(row.value);
  }

  update(changes: Partial<Record<PropertyKey, string>>): void {
    const entries = Object.entries(changes) as Array<[string, string | undefined]>;
    for (const [key, value] of entries) {
      if (!isRegisteredPropertyKey(key) || typeof value !== 'string') {
        throw new Error(`未注册或无效的配置项: ${key}`);
      }
    }
    if (entries.length === 0) return;

    const statement = this.database.prepare(`
      UPDATE properties
      SET value = ?, updated_at = CURRENT_TIMESTAMP
      WHERE key = ?
    `);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      for (const [key, value] of entries) {
        const result = statement.run(value!, key);
        if (Number(result.changes) === 0) {
          throw new Error(`数据库中未找到预注册配置项: ${key}`);
        }
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    if (this.ownsDatabase) {
      this.database.close();
    }
  }

  private seedRegisteredProperties(env: PropertyEnvSource): void {
    this.database.exec(PROPERTY_SCHEMA_SQL);
    const selectRow = this.database.prepare('SELECT key, value, description FROM properties WHERE key = ?');
    const insertRow = this.database.prepare(`
      INSERT INTO properties (key, value, description)
      VALUES (?, ?, ?)
    `);
    const updateDescription = this.database.prepare(`
      UPDATE properties
      SET description = ?
      WHERE key = ?
    `);

    this.database.exec('BEGIN IMMEDIATE');
    try {
      for (const definition of PROPERTY_DEFINITIONS) {
        const existing = selectRow.get(definition.key) as StoredPropertyRow | undefined;
        if (!existing) {
          insertRow.run(definition.key, definition.seedValue(env), definition.description);
        } else if (existing.description !== definition.description) {
          updateDescription.run(definition.description, definition.key);
        }
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

export function createLocalPropertyStore(
  workDir: string = process.cwd(),
  env: PropertyEnvSource = process.env
): SqlitePropertyStore {
  return new SqlitePropertyStore(workDir, env);
}
