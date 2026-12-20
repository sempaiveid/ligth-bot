// Хранилище: Postgres (Neon / Supabase / любой — POSTGRES_URL или DATABASE_URL),
// Upstash Redis (KV_REST_API_URL + KV_REST_API_TOKEN) или память (для тестов).
// Данные — в нескольких «хешах» (ключ → поле → значение), чтобы вебхук и tick не затирали друг друга.
import { Redis } from "@upstash/redis";
import { neon } from "@neondatabase/serverless";
import postgres from "postgres";

export interface Store {
  kind: string;
  hgetall(key: string): Promise<Record<string, string>>;
  /** Несколько хешей за один запрос. */
  hgetallMany(keys: string[]): Promise<Record<string, Record<string, string>>>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, values: Record<string, string>): Promise<void>;
  hsetnx(key: string, field: string, value: string): Promise<boolean>;
  /** Прибавить к числу в поле (атомарно); возвращает новое значение. */
  hincrby(key: string, field: string, by: number): Promise<number>;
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
  async hgetallMany(keys: string[]) {
    const p = this.r.pipeline();
    keys.forEach((k) => p.hgetall(P + k));
    const res = (await p.exec()) as any[];
    return Object.fromEntries(keys.map((k, i) => [k, (res[i] as Record<string, string>) || {}]));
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
  async hincrby(key: string, field: string, by: number) {
    return Number(await this.r.hincrby(P + key, field, Math.round(by)));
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
  async hgetallMany(keys: string[]) { return Object.fromEntries(keys.map((k) => [k, Object.fromEntries(this.h(k))])); }
  async hget(key: string, field: string) { return this.h(key).get(field) ?? null; }
  async hset(key: string, values: Record<string, string>) { for (const [k, v] of Object.entries(values)) this.h(key).set(k, v); }
  async hsetnx(key: string, field: string, value: string) {
    if (this.h(key).has(field)) return false;
    this.h(key).set(field, value);
    return true;
  }
  async hincrby(key: string, field: string, by: number) {
    const v = Number(this.h(key).get(field) || 0) + Math.round(by);
    this.h(key).set(field, String(v));
    return v;
  }
  async hdel(key: string, ...fields: string[]) { for (const f of fields) this.h(key).delete(f); }
  async lock(key: string) { if (this.locks.has(key)) return false; this.locks.add(key); return true; }
  async unlock(key: string) { this.locks.delete(key); }
}

/** Общая SQL-логика: таблицы svet_kv (k, f, v) и svet_lock. Создаются при первой ошибке «нет таблицы». */
abstract class SqlStore implements Store {
  abstract kind: string;
  protected abstract q(text: string, params?: any[]): Promise<any[]>;
  private async run(text: string, params: any[] = []): Promise<any[]> {
    try {
      return await this.q(text, params);
    } catch (e: any) {
      if (e?.code !== "42P01" && !/relation .* does not exist/i.test(String(e?.message))) throw e;
      await this.q("create table if not exists svet_kv (k text not null, f text not null, v text not null, primary key (k, f))");
      await this.q("create table if not exists svet_lock (k text primary key, until timestamptz not null)");
      return this.q(text, params);
    }
  }
  async hgetall(key: string) {
    const rows = await this.run("select f, v from svet_kv where k = $1", [key]);
    return Object.fromEntries(rows.map((r: any) => [r.f, r.v]));
  }
  async hgetallMany(keys: string[]) {
    const out: Record<string, Record<string, string>> = Object.fromEntries(keys.map((k) => [k, {}]));
    const rows = await this.run("select k, f, v from svet_kv where k = any($1::text[])", [keys]);
    for (const r of rows as any[]) out[r.k][r.f] = r.v;
    return out;
  }
  async hget(key: string, field: string) {
    const rows = await this.run("select v from svet_kv where k = $1 and f = $2", [key, field]);
    return rows.length ? (rows[0] as any).v : null;
  }
  async hset(key: string, values: Record<string, string>) {
    const entries = Object.entries(values);
    if (!entries.length) return;
    const params: string[] = [];
    const tuples = entries.map(([f, v], i) => { params.push(key, f, v); return `($${3 * i + 1}, $${3 * i + 2}, $${3 * i + 3})`; });
    await this.run(`insert into svet_kv (k, f, v) values ${tuples.join(", ")} on conflict (k, f) do update set v = excluded.v`, params);
  }
  async hsetnx(key: string, field: string, value: string) {
    const rows = await this.run("insert into svet_kv (k, f, v) values ($1, $2, $3) on conflict do nothing returning 1", [key, field, value]);
    return rows.length > 0;
  }
  async hincrby(key: string, field: string, by: number) {
    const rows = await this.run(
      `insert into svet_kv (k, f, v) values ($1, $2, $3::bigint::text)
       on conflict (k, f) do update set v = (coalesce(nullif(svet_kv.v, '')::bigint, 0) + $3::bigint)::text returning v`,
      [key, field, Math.round(by)]);
    return Number((rows[0] as any)?.v || 0);
  }
  async hdel(key: string, ...fields: string[]) {
    if (fields.length) await this.run("delete from svet_kv where k = $1 and f = any($2::text[])", [key, fields]);
  }
  async lock(key: string, seconds: number) {
    const rows = await this.run(
      `insert into svet_lock (k, until) values ($1, now() + make_interval(secs => $2::float8))
       on conflict (k) do update set until = excluded.until where svet_lock.until < now() returning k`, [key, seconds]);
    return rows.length > 0;
  }
  async unlock(key: string) {
    await this.run("delete from svet_lock where k = $1", [key]);
  }
}

/** Postgres по TCP (postgres.js) — любой Postgres. */
export class PgStore extends SqlStore {
  kind = "Postgres";
  private sql: postgres.Sql;
  constructor(url: string) {
    super();
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    this.sql = postgres(url, { ssl: local ? false : "require", max: 1, idle_timeout: 240, prepare: false, onnotice: () => {} });
  }
  protected q(text: string, params: any[] = []) {
    return this.sql.unsafe(text, params) as unknown as Promise<any[]>;
  }
}

/** Neon по HTTP: каждый запрос — один HTTPS-вызов, без установки соединения. Быстрее в serverless. */
export class NeonHttpStore extends SqlStore {
  kind = "Postgres (Neon, HTTP)";
  private sql: ReturnType<typeof neon>;
  constructor(url: string) {
    super();
    this.sql = neon(url);
  }
  protected async q(text: string, params: any[] = []) {
    return (await this.sql.query(text, params)) as any[];
  }
}

let cached: Store | null = null;
export function getStore(): Store {
  if (cached) return cached;
  const pg = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (pg) cached = /neon\.tech/.test(pg) && process.env.DB_DRIVER === "neon-http" ? new NeonHttpStore(pg) : new PgStore(pg);
  else if (url && token) cached = new UpstashStore(url, token);
  else throw new Error("Нет базы: подключи в Vercel → Storage базу Neon (Postgres) или Upstash (Redis) к этому проекту и сделай Redeploy");
  return cached;
}
export const setStore = (s: Store | null) => { cached = s; };

/** Регион базы по адресу (без секретов) — для диагностики. */
export function dbRegion(): string | null {
  const pg = process.env.POSTGRES_URL || process.env.DATABASE_URL || "";
  const m = pg.match(/@[^/:]*?\.([a-z]{2}-[a-z]+-\d)\.aws\.neon\.tech/);
  return m ? m[1] : null;
}
