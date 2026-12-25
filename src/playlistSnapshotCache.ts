/**
 * 按账号隔离的短期内存缓存，用于分页读取歌单时复用首页拿到的完整歌曲 ID。
 * 首页总是刷新快照，后续页命中时不再重拉完整歌单；写操作按歌单或整个账号失效。
 */
export class PlaylistSnapshotCache<T> {
  private readonly entries = new Map<string, { value: T; expires: number }>();

  constructor(private readonly ttlMs: number, private readonly maxEntries: number) {}

  get(scope: string, id: string): T | undefined {
    const key = this.key(scope, id);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(scope: string, id: string, value: T): void {
    const key = this.key(scope, id);
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + this.ttlMs });
    // Map 按插入顺序迭代，超出容量时淘汰最早写入的快照。
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(scope: string, id: string): void {
    this.entries.delete(this.key(scope, id));
  }

  clearScope(scope: string): void {
    const prefix = `${scope}\n`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  private key(scope: string, id: string): string {
    return `${scope}\n${id}`;
  }
}
