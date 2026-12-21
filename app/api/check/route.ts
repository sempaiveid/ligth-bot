import { cpuInfo, recordUsage } from "@/lib/usage";
import { checkSecret } from "@/lib/bot";
import { Dtek } from "@/lib/dtek";
import { renderCard } from "@/lib/card";
import { resolveGeo, reverseGeocode } from "@/lib/geo";
import { factDays } from "@/lib/schedule";
import { dbRegion, NeonHttpStore, PgStore, getStore, type Store } from "@/lib/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

async function bench(store: Store) {
  const keys = ["users", "addrs", "gsched", "meta", "sent", "pending"];
  const t: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    await store.hgetallMany(keys);
    t.push(Date.now() - t0);
  }
  const t0 = Date.now();
  await store.hset("bench", { x: String(Date.now()) });
  await store.hdel("bench", "x");
  return { kind: store.kind, loadMs: t, writeMs: Date.now() - t0 };
}

// Диагностика: /api/check?key=CRON_SECRET[&db][&dtek] — скорость базы и доступ к сайту ДТЭК.
export async function GET(req: Request) {
  if (!checkSecret(req)) return Response.json({ ok: false, error: "потрібен ключ" }, { status: 401 });
  const q = new URL(req.url).searchParams;
  const out: Record<string, any> = { region: process.env.VERCEL_REGION || null, dbRegion: dbRegion() };
  if (q.has("db")) {
    const url = process.env.POSTGRES_URL || process.env.DATABASE_URL || "";
    out.db = [];
    for (const s of [new PgStore(url), ...(/neon\.tech/.test(url) ? [new NeonHttpStore(url)] : [])]) {
      try { out.db.push(await bench(s)); } catch (e: any) { out.db.push({ kind: s.kind, error: String(e?.message || e) }); }
    }
    out.active = getStore().kind;
  }
  if (q.has("dtek") || (!q.has("db") && !q.has("card") && !q.has("geo") && !q.has("addrs") && !q.has("state"))) {
    const t0 = Date.now();
    const d = new Dtek(q.has("cache") ? getStore() : undefined);
    try {
      const ok = await d.ready();
      const { html, ...page } = d.debug;
      out.dtek = { ok, source: d.name, error: d.err || null, days: ok ? Object.keys(factDays(d.fact)) : [], ms: Date.now() - t0, page };
      if (q.has("dump") && html) {
        // где теперь график: упоминания и их окружение, скрипты, похожее на данные очередей
        const around = (re: RegExp, n = 6, w = 160) => {
          const res: string[] = [];
          for (const m of html.matchAll(re)) {
            res.push(html.slice(Math.max(0, m.index! - w), m.index! + w).replace(/\s+/g, " "));
            if (res.length >= n) break;
          }
          return res;
        };
        out.dump = {
          disconSchedule: around(/DisconSchedule/g),
          gpv: around(/GPV\d/g, 3),
          fact: around(/[^a-z]fact[^a-z]/gi, 4),
          scripts: [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1]).filter((x) => !/google|facebook|gtm|analytics/i.test(x)).slice(0, 30),
          iframes: [...html.matchAll(/<iframe[^>]*src="([^"]+)"/g)].map((m) => m[1]).slice(0, 10),
          inline: [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1].trim().replace(/\s+/g, " ").slice(0, 140)).filter(Boolean).slice(0, 30),
          words: around(/черг|графік|Графік|discon|Введіть|адрес[уи]/g, 12, 120),
        };
      }
      if (ok && q.has("probe")) {
        out.probe = q.has("scan") ? null : await d.debugProbe([["method", "getHomeNum"], ["data[0][name]", "city"], ["data[0][value]", q.get("city") || ""],
          ["data[1][name]", "street"], ["data[1][value]", q.get("street") || ""], ["data[2][name]", "house_num"], ["data[2][value]", ""]]);
        if (q.has("scan")) { try { out.scan = await d.debugScan(); } catch (e: any) { out.scan = { error: String(e?.message || e).slice(0, 500) }; } }
      }
      if (ok && q.has("streets")) {
        const t1 = Date.now();
        try {
          out.dtek.settlements = Object.keys(await d.streets(true)).length;
        } catch (e: any) {
          out.dtek.streetsError = String(e?.message || e);
        }
        out.dtek.streetsMs = Date.now() - t1;
      }
    } finally {
      await d.close();
      out.dtek.browserCpu = d.lastBrowser; // процессор Chromium против времени работы
    }
  }
  if (q.get("geo")) {
    // геолокация: /api/check?key=…&geo=46.48,30.73 — что вернула карта и какой дом нашёлся в базе ДТЭК
    const [lat, lon] = String(q.get("geo")).split(",").map(Number);
    const t0 = Date.now();
    const d = new Dtek(getStore());
    try {
      const place = await reverseGeocode(lat, lon);
      out.geo = { place, result: await resolveGeo(d, place), ms: Date.now() - t0 };
    } catch (e: any) {
      out.geo = { error: String(e?.message || e), ms: Date.now() - t0 };
    } finally {
      await d.close();
    }
  }
  if (q.has("state")) {
    // что бот сейчас знает: служебные отметки и график выбранной очереди
    const store = getStore();
    const [meta, gs] = await Promise.all([store.hgetall("meta"), store.hgetall("gsched")]);
    out.meta = Object.fromEntries(Object.entries(meta || {}).filter(([k]) => !/token|secret|owner/i.test(k)));
    const g = q.get("group");
    out.gsched = g ? JSON.parse(gs?.[g] || "null") : Object.keys(gs || {});
    out.usage = await store.hgetall("usage");
    out.cpu = cpuInfo(out.usage, Date.now());
  }
  if (q.has("addrs")) {
    // адреса подписчиков: что записано в базе и что сейчас показывает ДТЕК по дому
    const store = getStore();
    const d = new Dtek(store);
    try {
      const addrs = await store.hgetall("addrs");
      out.addrs = [];
      for (const v of Object.values(addrs)) {
        const a = JSON.parse(v);
        let live: any = null;
        try { live = (await d.houses(a.city, a.street, true))[a.house] || null; } catch (e: any) { live = { error: String(e?.message || e) }; }
        out.addrs.push({ house: `${a.city}, ${a.street}, ${a.house}`, group: a.group, saved: a.home, near: a.near || "", live });
      }
    } finally {
      await d.close();
    }
  }
  if (q.has("card")) {
    // отрисовка картинки на сервере (шрифты, wasm): два раза — холодный и тёплый
    const demo = { title: "Черга 5.1", status: { on: true, text: "Світло є" },
      days: [{ label: "Сьогодні", sub: "ср 09.12", slots: "1".repeat(20) + "0".repeat(8) + "1".repeat(20), nowMin: 600 }] };
    const ms: number[] = [];
    let bytes = 0;
    try {
      for (let i = 0; i < 2; i++) { const t = Date.now(); bytes = (await renderCard(demo)).length; ms.push(Date.now() - t); }
      out.card = { ok: true, ms, bytes };
    } catch (e: any) {
      out.card = { ok: false, error: String(e?.message || e) };
    }
  }
  await recordUsage(getStore(), Date.now()); // диагностика тоже тратит лимит Vercel
  return Response.json(out);
}
