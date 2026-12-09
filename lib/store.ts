// Хранилище: Postgres (Neon / Supabase / любой — POSTGRES_URL или DATABASE_URL),
// Upstash Redis (KV_REST_API_URL + KV_REST_API_TOKEN) или память (для тестов).
// Данные — в нескольких «хешах» (ключ → поле → значение), чтобы вебхук и tick не затирали друг друга.
import { Redis } from "@upstash/redis";
import postgres from "postgres";

export interface Store {
  kind: string;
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
  kind = "Upstash Redis";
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
  kind = "память";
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

export class PgStore implements Store {
  kind = "Postgres";
  private sql: postgres.Sql;
  private ready: Promise<void> | null = null;
  constructor(url: string) {
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    this.sql = postgres(url, { ssl: local ? false : "require", max: 1, idle_timeout: 20, prepare: false, onnotice: () => {} });
  }
  private init() {
    this.ready ||= (async () => {
      await this.sql`create table if not exists svet_kv (k text not null, f text not null, v text not null, primary key (k, f))`;
      await this.sql`create table if not exists svet_lock (k text primary key, until timestamptz not null)`;
    })();
    return this.ready;
  }
  async hgetall(key: string) {
    await this.init();
    const rows = await this.sql`select f, v from svet_kv where k = ${key}`;
    return Object.fromEntries(rows.map((r: any) => [r.f, r.v]));
  }
  async hget(key: string, field: string) {
    await this.init();
    const rows = await this.sql`select v from svet_kv where k = ${key} and f = ${field}`;
    return rows.length ? (rows[0] as any).v : null;
  }
  async hset(key: string, values: Record<string, string>) {
    const rows = Object.entries(values).map(([f, v]) => ({ k: key, f, v }));
    if (!rows.length) return;
    await this.init();
    await this.sql`insert into svet_kv ${this.sql(rows, "k", "f", "v")} on conflict (k, f) do update set v = excluded.v`;
  }
  async hsetnx(key: string, field: string, value: string) {
    await this.init();
    const rows = await this.sql`insert into svet_kv (k, f, v) values (${key}, ${field}, ${value}) on conflict do nothing returning 1`;
    return rows.length > 0;
  }
  async hdel(key: string, ...fields: string[]) {
    if (!fields.length) return;
    await this.init();
    await this.sql`delete from svet_kv where k = ${key} and f = any(${fields})`;
  }
  async lock(key: string, seconds: number) {
    await this.init();
    const rows = await this.sql`
      insert into svet_lock (k, until) values (${key}, now() + make_interval(secs => ${seconds}))
      on conflict (k) do update set until = excluded.until where svet_lock.until < now()
      returning k`;
    return rows.length > 0;
  }
  async unlock(key: string) {
    await this.init();
    await this.sql`delete from svet_lock where k = ${key}`;
  }
}

let cached: Store | null = null;
export function getStore(): Store {
  if (cached) return cached;
  const pg = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (pg) cached = new PgStore(pg);
  else if (url && token) cached = new UpstashStore(url, token);
  else throw new Error("Нет базы: подключи в Vercel → Storage базу Neon (Postgres) или Upstash (Redis) к этому проекту и сделай Redeploy");
  return cached;
}
export const setStore = (s: Store | null) => { cached = s; };
