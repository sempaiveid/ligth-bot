// Хранилище: Upstash Redis (подключается в Vercel → Storage) или память (для тестов).
// Всё лежит в нескольких хешах, чтобы вебхук и tick не затирали изменения друг друга.
import { Redis } from "@upstash/redis";

export interface Store {
  hgetall(key: string): Promise<Record<string, string>>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, values: Record<string, string>): Promise<void>;
  hsetnx(key: string, field: string, value: string): Promise<boolean>;
  hdel(key: string, ...fields: string[]): Promise<void>;
  lock(key: string, seconds: number): Promise<boolean>;
  unlock(key: string): Promise<void>;
}

const P = "svet:";

class UpstashStore implements Store {
  private r: Redis;
  constructor(url: string, token: string) {
    this.r = new Redis({ url, token, automaticDeserialization: false });
  }
  async hgetall(key: string) {
    return ((await this.r.hgetall(P + key)) as Record<string, string>) || {};
  }
  async hget(key: string, field: string) {
    return ((await this.r.hget(P + key, field)) as string | null) ?? null;
  }
  async hset(key: string, values: Record<string, string>) {
    if (Object.keys(values).length) await this.r.hset(P + key, values);
  }
  async hsetnx(key: string, field: string, value: string) {
    return (await this.r.hsetnx(P + key, field, value)) === 1;
  }
  async hdel(key: string, ...fields: string[]) {
    if (fields.length) await this.r.hdel(P + key, ...fields);
  }
  async lock(key: string, seconds: number) {
    return (await this.r.set(P + key, "1", { nx: true, ex: seconds })) === "OK";
  }
  async unlock(key: string) {
    await this.r.del(P + key);
  }
}

export class MemoryStore implements Store {
  data = new Map<string, Map<string, string>>();
  locks = new Set<string>();
  private h(key: string) {
    if (!this.data.has(key)) this.data.set(key, new Map());
    return this.data.get(key)!;
  }
  async hgetall(key: string) { return Object.fromEntries(this.h(key)); }
  async hget(key: string, field: string) { return this.h(key).get(field) ?? null; }
  async hset(key: string, values: Record<string, string>) { for (const [k, v] of Object.entries(values)) this.h(key).set(k, v); }
  async hsetnx(key: string, field: string, value: string) {
    if (this.h(key).has(field)) return false;
    this.h(key).set(field, value);
    return true;
  }
  async hdel(key: string, ...fields: string[]) { for (const f of fields) this.h(key).delete(f); }
  async lock(key: string) { if (this.locks.has(key)) return false; this.locks.add(key); return true; }
  async unlock(key: string) { this.locks.delete(key); }
}

let cached: Store | null = null;
export function getStore(): Store {
  if (cached) return cached;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("Нет базы: подключи Upstash Redis в Vercel → Storage (переменные KV_REST_API_URL / KV_REST_API_TOKEN)");
  }
  cached = new UpstashStore(url, token);
  return cached;
}
export const setStore = (s: Store | null) => { cached = s; };
