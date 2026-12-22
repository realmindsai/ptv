import type { Redis } from 'ioredis';

export class Cache {
  constructor(private readonly client: Pick<Redis, 'get' | 'setex'>) {}

  private key(ns: string, k: string): string {
    // ':' separates the segments, so one inside a segment is escaped; '%' is
    // escaped too, or a literal "%3A" would collide with an escaped colon.
    // Keys without either character are unchanged, so existing entries stay
    // reachable (ptv-put).
    const seg = (s: string) => s.replace(/%/g, '%25').replace(/:/g, '%3A');
    return `ptv:${seg(ns)}:${seg(k)}`;
  }

  async get<T>(ns: string, k: string): Promise<T | null> {
    try {
      const raw = await this.client.get(this.key(ns, k));
      return raw === null ? null : (JSON.parse(raw) as T);
    } catch {
      return null;
    }
  }

  async setex(ns: string, k: string, ttlSeconds: number, value: unknown): Promise<void> {
    try {
      await this.client.setex(this.key(ns, k), ttlSeconds, JSON.stringify(value));
    } catch {
      /* graceful pass-through */
    }
  }
}

export function makeRedisClient(url: string | undefined): Redis | null {
  if (!url) return null;
  // Lazy import so cache.ts is importable in CLI-only paths without ioredis at runtime.
  const IORedis = require('ioredis');
  return new IORedis(url) as Redis;
}
