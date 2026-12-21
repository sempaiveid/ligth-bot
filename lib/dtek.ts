import { readdirSync, readFileSync } from "node:fs";
import { addBrowserMs } from "./usage";
import { BASE, UA } from "./config";
import type { Store } from "./store";

export class SourceError extends Error {}

/** Достаёт JSON из `DisconSchedule.<name> = {...}` во встроенном скрипте страницы. */
export function extractJsObject(page: string, name: string): any {
  const marker = `DisconSchedule.${name}`;
  let i = page.indexOf(marker);
  while (i !== -1) {
    let j = i + marker.length;
    while (j < page.length && /\s/.test(page[j])) j++;
    if (page[j] === "=" && page[j + 1] !== "=") {
      j++;
      while (j < page.length && /\s/.test(page[j])) j++;
      const end = jsonEnd(page, j);
      if (end > j) {
        try {
          return JSON.parse(page.slice(j, end));
        } catch { /* ищем дальше */ }
      }
    }
    i = page.indexOf(marker, i + 1);
  }
  return null;
}

function jsonEnd(s: string, start: number): number {
  const open = s[start];
  if (open !== "{" && open !== "[") return -1;
  let depth = 0, inStr = false;
  for (let k = start; k < s.length; k++) {
    const c = s[k];
    if (inStr) {
      if (c === "\\") k++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return -1;
}

export function findCsrf(page: string): string {
  const m = page.match(/name="csrf-token"\s+content="([^"]*)"/) || page.match(/content="([^"]*)"\s+name="csrf-token"/);
  return m ? m[1] : "";
}

/** Коротко, что за страницу отдал сайт: заголовок, признаки защиты, начало текста (для диагностики). */
export function pageSummary(page: string): string {
  const title = (page.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || "").trim();
  const flags = ["incapsula", "hcaptcha", "recaptcha", "captcha", "Request unsuccessful", "Access denied", "cloudflare", "DisconSchedule"]
    .filter((f) => page.toLowerCase().includes(f.toLowerCase()));
  const text = page.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 300);
  return `${page.length} байт; title «${title}»; ${flags.join(",") || "—"}; текст: ${text}`;
}

function checkFact(fact: any, page = ""): any {
  if (fact && typeof fact === "object" && fact.data && typeof fact.data === "object") return fact;
  const hint = /incapsula|captcha/i.test(page) ? " (захист від ботів)" : "";
  throw new SourceError("на сторінці немає DisconSchedule.fact" + hint);
}

function parseAjax(txt: string): any {
  let obj: any;
  try {
    obj = JSON.parse(txt);
  } catch {
    throw new SourceError(`ajax повернув не JSON: ${pageSummary(txt).slice(0, 260)}`);
  }
  if (!obj || ![true, 1, "true"].includes(obj.result)) throw new SourceError(`ajax result=${obj?.result}`);
  return obj;
}

const JS_AJAX = `async ([url, body, token]) => {
  const r = await fetch(url, {method: 'POST', credentials: 'same-origin', body,
    headers: {'X-CSRF-Token': token, 'X-Requested-With': 'XMLHttpRequest',
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'}});
  return await r.text();
}`;

type Fields = [string, string][];
type Cached<T> = { at: number; data: T };

/**
 * Процессорное время Chromium со всеми его процессами (Linux: /proc/<pid>/stat, utime+stime в тиках по 10 мс).
 * process.cpuUsage() видит только Node, а Vercel считает весь процессор функции.
 */
function browserCpuMs(browser: any): number | null {
  try {
    const pid = browser?.process?.()?.pid;
    if (!pid) return null;
    const procs = new Map<number, { ppid: number; ticks: number }>();
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const st = readFileSync(`/proc/${d}/stat`, "utf8");
        const f = st.slice(st.lastIndexOf(")") + 2).split(" "); // поля с 3-го: state, ppid, … utime(14), stime(15)
        procs.set(Number(d), { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]) });
      } catch { /* процесс уже завершился */ }
    }
    if (!procs.has(pid)) return null;
    const tree = new Set([pid]);
    for (let grew = true; grew;) {
      grew = false;
      for (const [p, x] of procs) if (!tree.has(p) && tree.has(x.ppid)) { tree.add(p); grew = true; }
    }
    let ticks = 0;
    for (const p of tree) ticks += procs.get(p)!.ticks;
    return ticks * 10;
  } catch {
    return null;
  }
}

/** Что браузеру грузить незачем: для графика нужны HTML, скрипты сайта и его проверка «вы не бот». */
const BLOCK_TYPES = new Set(["image", "media", "font", "stylesheet", "texttrack", "manifest", "eventsource", "websocket"]);
const BLOCK_HOSTS = /^https?:\/\/([^/]*\.)?(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googleadservices\.com|googlesyndication\.com|hotjar\.(com|io)|facebook\.(net|com)|clarity\.ms|yandex\.(ru|net)|tiktok\.com)\/|^https?:\/\/www\.google\.com\/(rmkt|ccm|pagead)\//;
const STREETS_TTL = 3 * 86400e3;   // справочник улиц меняется редко
const HOUSES_TTL = 12 * 3600e3;    // дома и очереди на улице
let memStreets: Cached<Record<string, string[]>> | null = null; // живёт, пока функция «тёплая»

/** Сайт ДТЭК: сначала обычный запрос, если не пускают — headless Chromium. Страница грузится один раз. */
export class Dtek {
  fact: any = null;
  name = "";
  err = "";
  private tried = false;
  private mode: "http" | "browser" | null = null;
  private csrf = "";
  private cookies = "";
  private browser: any = null;
  private page: any = null;
  private browserAt = 0; // когда запустили Chromium — для учёта процессора
  lastBrowser: { cpuMs: number | null; wallMs: number } | null = null;
  /** Свой первый запрос страницы к /ua/ajax ответил — после этого защита сайта пропускает и наши. */
  private pageAjax: Promise<void> | null = null;
  private streetsCache: Record<string, string[]> | null = null;
  private housesCache = new Map<string, Record<string, any>>();
  private freshHouses = new Set<string>();

  /** store — для кэша справочника улиц, домов и сессии в базе. */
  constructor(private store?: Store) {}

  private async getCached<T>(field: string, ttl: number): Promise<T | null> {
    if (!this.store) return null;
    try {
      const raw = await this.store.hget("dtek", field);
      if (!raw) return null;
      const c = JSON.parse(raw) as Cached<T>;
      return Date.now() - c.at < ttl ? c.data : null;
    } catch { return null; }
  }
  private async putCached(field: string, data: any) {
    if (!this.store) return;
    try { await this.store.hset("dtek", { [field]: JSON.stringify({ at: Date.now(), data }) }); } catch (e) { console.log("кэш ДТЭК:", String(e)); }
  }

  /** Для диагностики: что есть в окне страницы и в её скриптах про график. */
  async debugScan(): Promise<any> {
    if (!this.page) return null;
    return this.page.evaluate(`(async () => {
      const keys = Object.keys(window).filter((k) => /discon|schedul|shutdown|fact|graph|preset|gpv/i.test(k));
      const out = { keys, scripts: {} };
      out.links = [...new Set([...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") + " | " + (a.textContent || "").trim().slice(0, 40))
        .filter((x) => /shutdown|outage|avar|vidkl|emerg|map|мап|карт|аварі|відключ/i.test(x)))].slice(0, 30);
      out.discon = typeof DisconSchedule !== "undefined" ? Object.keys(DisconSchedule) : null;
      out.banner = [...document.querySelectorAll("div,p,span")].map((e) => (e.childElementCount ? "" : (e.textContent || "").trim()))
        .filter((t) => t.length > 20 && t.length < 400 && /аварі|екстрен|ГАВ|стабілізац/i.test(t)).slice(0, 12);
      const srcs = [...document.querySelectorAll("script[src]")].map((s) => s.getAttribute("src"))
        .filter((s) => s && (s.startsWith("/") || s.includes("dtek-oem")) && !/libs[.]js|jquery|yii|Incapsula/.test(s));
      const inl = [...document.querySelectorAll("script:not([src])")].map((s) => s.textContent || "");
      out.inline = [];
      for (const t of inl) for (const re of [/getHomeNum/g, /ajaxUrl|[/]ajax/g]) {
        let m; let n = 0;
        while ((m = re.exec(t)) && n < 2) { out.inline.push(t.slice(Math.max(0, m.index - 200), m.index + 300)); n++; }
      }
      out.inline = out.inline.slice(0, 8);
      for (const src of srcs) {
        try {
          const t = await (await fetch(src)).text();
          const hits = [];
          out.methods = [...new Set([...(out.methods || []), ...[...t.matchAll(/["'](get[A-Z][A-Za-z0-9_]+)["']/g)].map((m) => m[1])])];
          for (const re of [/getHomeNum/g, /getStreets/g, /DisconSchedule[.]ajax|ajax *[:=]/g]) {
            let m; let n = 0;
            while ((m = re.exec(t)) && n < 3) { hits.push(t.slice(Math.max(0, m.index - 120), m.index + 160)); n++; }
          }
          out.scripts[src] = { size: t.length, hits };
        } catch (e) { out.scripts[src] = String(e); }
      }
      return out;
    })()`);
  }

  /** Пробы запроса домов разными способами (для /api/check?probe): что пропускает защита сайта. */
  async debugProbe(fields: Fields): Promise<any> {
    if (!this.page) return null;
    const body = new URLSearchParams(fields).toString();
    const run = (js: string) => this.page.evaluate(js).catch((e: any) => "ERR " + (e?.message || e));
    const out: any = {};
    out.cookies = await run("document.cookie.split(';').map((c) => c.trim().split('=')[0])");
    out.jquery = await run("typeof jQuery");
    out.ajaxSetup = await run("typeof jQuery !== 'undefined' ? JSON.stringify(Object.keys(jQuery.ajaxSettings.headers || {})) : null");
    const short = (t: any) => typeof t === "string" ? pageSummary(t).slice(0, 200) : t;
    const first = await run(`(${JS_AJAX})(${JSON.stringify([BASE + "/ua/ajax", body, this.csrf])})`);
    out.fetch = short(first);
    try { out.data = JSON.parse(first).data; } catch { /* не JSON */ }
    out.jq = short(await run(`new Promise((res) => {
      if (typeof jQuery === 'undefined') return res('no jQuery');
      jQuery.ajax({url: '/ua/ajax', type: 'POST', data: ${JSON.stringify(body)}, dataType: 'text',
        success: (t) => res(t), error: (x) => res('HTTP ' + x.status + ' ' + String(x.responseText || '').slice(0, 300))});
    })`));
    await new Promise((r) => setTimeout(r, 6000)); // дать скрипту защиты дописать свои куки
    out.cookiesLater = await run("document.cookie.split(';').map((c) => c.trim().split('=')[0])");
    out.fetchLater = short(await run(`(${JS_AJAX})(${JSON.stringify([BASE + "/ua/ajax", body, this.csrf])})`));
    out.net = this.debug.net;
    return out;
  }

  /** Что отдал сайт в последний раз (для /api/check). */
  debug: { http?: string; browser?: string; html?: string; net?: string[] } = {};

  async ready(): Promise<boolean> {
    if (!this.tried) {
      this.tried = true;
      const errs: string[] = [];
      try {
        await this.openHttp();
      } catch (e: any) {
        errs.push(`http: ${e?.message || e}`);
        try {
          await this.openBrowser();
        } catch (e2: any) {
          errs.push(`браузер: ${e2?.message || e2}`);
        }
      }
      this.err = errs.join("; ");
      if (errs.length) console.log("ДТЭК:", this.err.slice(0, 300));
    }
    return this.fact !== null;
  }

  private async openHttp() {
    const r = await fetch(BASE + "/ua/shutdowns", {
      headers: { "User-Agent": UA, Accept: "text/html,application/json;q=0.9,*/*;q=0.8", "Accept-Language": "uk-UA,uk;q=0.9" },
      signal: AbortSignal.timeout(25000),
    });
    const page = await r.text();
    this.debug.http = `HTTP ${r.status}; ${pageSummary(page)}`;
    if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
    this.fact = checkFact(extractJsObject(page, "fact"), page);
    this.csrf = findCsrf(page);
    this.cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
    this.mode = "http";
    this.name = "сайт ДТЕК";
  }

  private async openBrowser() {
    const puppeteer: any = await import("puppeteer-core");
    let executablePath = process.env.CHROME_PATH || "";
    let args: string[] = ["--no-sandbox", "--disable-blink-features=AutomationControlled"];
    if (!executablePath) {
      const chromium: any = (await import("@sparticuz/chromium")).default;
      executablePath = await chromium.executablePath();
      args = [...chromium.args, "--disable-blink-features=AutomationControlled"];
    }
    this.browser = await puppeteer.launch({ args, executablePath, headless: "shell" });
    this.browserAt = Date.now();
    this.page = await this.browser.newPage();
    await this.page.setUserAgent(UA);
    await this.page.setExtraHTTPHeaders({ "Accept-Language": "uk-UA,uk;q=0.9" });
    // какие запросы делает страница (xhr/fetch) — чтобы видеть, откуда берётся график
    const net: string[] = (this.debug.net = []);
    // Лишнее не грузим: картинки, шрифты, стили, счётчики, запись сессий (Hotjar) — это основная работа процессора,
    // а для графика нужны только HTML, скрипты сайта и его проверка «вы не бот».
    await this.page.setRequestInterception(true);
    this.page.on("request", (r: any) => {
      if (["xhr", "fetch"].includes(r.resourceType()) && net.length < 40) net.push(`→ ${r.method()} ${r.url()} ${String(r.postData() || "").slice(0, 200)}`);
      if (r.isInterceptResolutionHandled?.()) return;
      if (BLOCK_TYPES.has(r.resourceType()) || BLOCK_HOSTS.test(r.url())) r.abort().catch(() => {});
      else r.continue().catch(() => {});
    });
    this.page.on("response", async (r: any) => {
      try {
        if (!["xhr", "fetch"].includes(r.request().resourceType()) || net.length >= 40) return;
        net.push(`← ${r.status()} ${r.url()} ${(await r.text()).slice(0, 400)}`);
      } catch { /* тело недоступно */ }
    });
    await this.loadPage();
    let fact: any = null, html = "";
    for (let i = 0; i < 25; i++) { // ждём, пока пройдёт проверка «вы не бот»
      try {
        html = await this.page.content();
        fact = extractJsObject(html, "fact") ||
          (await this.page.evaluate("(typeof DisconSchedule !== 'undefined' && DisconSchedule.fact) || null"));
      } catch {
        fact = null;
      }
      if (fact?.data) break;
      // жёсткая блокировка (а не проверка «вы не бот») — ждать бесполезно
      if (/Request unsuccessful|Access denied/i.test(html)) throw new SourceError("сайт блокує запити з сервера (Incapsula: Request unsuccessful)");
      await new Promise((r) => setTimeout(r, 2000));
    }
    this.debug.browser = pageSummary(html);
    this.debug.html = html;
    this.fact = checkFact(fact, html);
    this.csrf = findCsrf(html) || (await this.page.evaluate(
      "(document.querySelector('meta[name=\"csrf-token\"]') || {}).content || ''"));
    this.mode = "browser";
    this.name = "сайт ДТЕК (браузер)";
  }

  /** Открыть (или заново открыть) страницу отключений и запомнить, когда она сама сходит в /ua/ajax. */
  private async loadPage() {
    this.pageAjax = new Promise<void>((resolve) => {
      const on = (r: any) => {
        if (!r.url().includes("/ua/ajax")) return;
        this.page.off("response", on);
        resolve();
      };
      this.page.on("response", on);
    });
    await this.page.goto(BASE + "/ua/shutdowns", { waitUntil: "domcontentloaded", timeout: 60000 });
  }

  /** Запрос к /ua/ajax из браузера. Защита сайта иногда отвечает «Request unsuccessful» —
   *  тогда открываем страницу заново (как человек, нажавший «обновить») и пробуем ещё. */
  private async browserAjax(body: string): Promise<any> {
    if (!this.page) await this.openBrowser(); // браузер уже закрыли, а запрос всё-таки нужен
    let last: any;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) {
        await this.loadPage();
        for (let i = 0; i < 10; i++) { // дождаться, пока страница пройдёт проверку
          const html = await this.page.content().catch(() => "");
          const csrf = findCsrf(html);
          if (csrf) { this.csrf = csrf; break; }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      // свои запросы — после первого запроса самой страницы (не дольше 5 с)
      await Promise.race([this.pageAjax, new Promise((r) => setTimeout(r, 5000))]);
      let txt: string;
      try {
        txt = await this.page.evaluate(`(${JS_AJAX})(${JSON.stringify([BASE + "/ua/ajax", body, this.csrf])})`);
      } catch (e: any) {
        throw new SourceError(`ajax у браузері: ${e?.message || e}`);
      }
      try {
        return parseAjax(txt);
      } catch (e) {
        last = e;
        if (!/Request unsuccessful|Incapsula|Access denied/i.test(txt)) throw e; // не блокировка — повтор не поможет
        console.log(`ДТЕК: запит заблоковано, відкриваю сторінку заново (спроба ${attempt + 2})`);
      }
    }
    throw last;
  }

  private async httpAjax(body: string, csrf: string, cookies: string): Promise<any> {
    const r = await fetch(BASE + "/ua/ajax", {
      method: "POST", body, signal: AbortSignal.timeout(20000),
      headers: {
        "User-Agent": UA, "X-CSRF-Token": csrf, "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Referer: BASE + "/ua/shutdowns", Origin: BASE, Cookie: cookies,
      },
    });
    return parseAjax(await r.text());
  }

  async ajax(fields: Fields): Promise<any> {
    const body = new URLSearchParams(fields).toString();
    // Куки прошлой сессии не переиспользуем: у каждого запуска функции на Vercel свой IP, и чужие куки
    // настораживают защиту сайта — после этого она не пускает и браузер. Справочник и дома и так берутся из базы.
    if (!this.mode && !(await this.ready())) throw new SourceError(this.err || "сайт ДТЕК недоступний");
    if (this.mode === "http") {
      try {
        return await this.httpAjax(body, this.csrf, this.cookies);
      } catch (e) {
        await this.openBrowser(); // запросы без браузера не прошли — открываем браузер
      }
    }
    return this.browserAjax(body);
  }

  async streets(force = false): Promise<Record<string, string[]>> {
    if (!this.streetsCache && !force) {
      if (memStreets && Date.now() - memStreets.at < STREETS_TTL) this.streetsCache = memStreets.data;
      else {
        const c = await this.getCached<Record<string, string[]>>("streets", STREETS_TTL);
        if (c) { this.streetsCache = c; memStreets = { at: Date.now(), data: c }; }
      }
    }
    if (!this.streetsCache || force) {
      const st = (await this.ajax([["method", "getStreets"]])).streets;
      if (!st || typeof st !== "object") throw new SourceError("getStreets: порожній список");
      this.streetsCache = {};
      for (const [c, v] of Object.entries(st)) {
        this.streetsCache[c] = (Array.isArray(v) ? v : Object.values(v || {})).filter((x) => typeof x === "string") as string[];
      }
      memStreets = { at: Date.now(), data: this.streetsCache };
      await this.putCached("streets", this.streetsCache);
    }
    return this.streetsCache!;
  }

  /** Сколько лет кэшу справочника улиц (мс) или Infinity. */
  async streetsAge(): Promise<number> {
    if (!this.store) return Infinity;
    try {
      const raw = await this.store.hget("dtek", "streets");
      return raw ? Date.now() - JSON.parse(raw).at : Infinity;
    } catch { return Infinity; }
  }

  /** fresh — обязательно с сайта (для текущих отключений по адресу); иначе можно из кэша в базе. */
  async houses(city: string, street: string, fresh = false): Promise<Record<string, any>> {
    const key = `${city}|${street}`;
    if (!this.housesCache.has(key) && !fresh) {
      const c = await this.getCached<Record<string, any>>(`houses:${key}`, HOUSES_TTL);
      if (c) this.housesCache.set(key, c);
    }
    if (!this.housesCache.has(key) || (fresh && !this.freshHouses.has(key))) {
      const data = (await this.ajax([
        ["method", "getHomeNum"],
        ["data[0][name]", "city"], ["data[0][value]", city],
        ["data[1][name]", "street"], ["data[1][value]", street],
        ["data[2][name]", "house_num"], ["data[2][value]", ""],
      ])).data;
      if (!data || typeof data !== "object") throw new SourceError("getHomeNum: немає data");
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(data)) if (k !== "-" && v && typeof v === "object") out[k] = v;
      this.housesCache.set(key, out);
      this.freshHouses.add(key);
      await this.putCached(`houses:${key}`, out);
    }
    return this.housesCache.get(key)!;
  }

  /** Браузер больше не нужен (всё взяли) — закрыть, чтобы не жёг процессор, пока бот рассылает сообщения. */
  async close() {
    // настоящее процессорное время Chromium (до закрытия, пока процессы живы); если не вышло — время работы
    const cpu = this.browser ? browserCpuMs(this.browser) : null;
    try {
      await this.browser?.close();
    } catch { /* уже закрыт */ }
    if (this.browserAt) {
      this.lastBrowser = { cpuMs: cpu, wallMs: Date.now() - this.browserAt };
      addBrowserMs(cpu ?? this.lastBrowser.wallMs);
    }
    this.browserAt = 0;
    this.browser = null;
    this.page = null;
  }
}
