import { BASE, UA } from "./config";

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

function checkFact(fact: any, page = ""): any {
  if (fact && typeof fact === "object" && fact.data && typeof fact.data === "object") return fact;
  const hint = /incapsula|captcha/i.test(page) ? " (защита от ботов)" : "";
  throw new SourceError("на странице нет DisconSchedule.fact" + hint);
}

function parseAjax(txt: string): any {
  let obj: any;
  try {
    obj = JSON.parse(txt);
  } catch {
    throw new SourceError("ajax вернул не JSON");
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
  private streetsCache: Record<string, string[]> | null = null;
  private housesCache = new Map<string, Record<string, any>>();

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
    if (!r.ok) throw new SourceError(`HTTP ${r.status}`);
    this.fact = checkFact(extractJsObject(page, "fact"), page);
    this.csrf = findCsrf(page);
    this.cookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
    this.mode = "http";
    this.name = "сайт ДТЭК";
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
    this.page = await this.browser.newPage();
    await this.page.setUserAgent(UA);
    await this.page.setExtraHTTPHeaders({ "Accept-Language": "uk-UA,uk;q=0.9" });
    await this.page.goto(BASE + "/ua/shutdowns", { waitUntil: "domcontentloaded", timeout: 60000 });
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
      await new Promise((r) => setTimeout(r, 2000));
    }
    this.fact = checkFact(fact, html);
    this.csrf = findCsrf(html) || (await this.page.evaluate(
      "(document.querySelector('meta[name=\"csrf-token\"]') || {}).content || ''"));
    this.mode = "browser";
    this.name = "сайт ДТЭК (браузер)";
  }

  async ajax(fields: Fields): Promise<any> {
    if (!(await this.ready())) throw new SourceError(this.err || "сайт ДТЭК недоступен");
    const body = new URLSearchParams(fields).toString();
    if (this.mode === "http") {
      try {
        const r = await fetch(BASE + "/ua/ajax", {
          method: "POST", body, signal: AbortSignal.timeout(25000),
          headers: {
            "User-Agent": UA, "X-CSRF-Token": this.csrf, "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            Referer: BASE + "/ua/shutdowns", Origin: BASE, Cookie: this.cookies,
          },
        });
        return parseAjax(await r.text());
      } catch (e) {
        await this.openBrowser(); // страница отдалась, а ajax — нет: пробуем браузером
      }
    }
    let txt: string;
    try {
      txt = await this.page.evaluate(`(${JS_AJAX})(${JSON.stringify([BASE + "/ua/ajax", body, this.csrf])})`);
    } catch (e: any) {
      throw new SourceError(`ajax в браузере: ${e?.message || e}`);
    }
    return parseAjax(txt);
  }

  async streets(): Promise<Record<string, string[]>> {
    if (!this.streetsCache) {
      const st = (await this.ajax([["method", "getStreets"]])).streets;
      if (!st || typeof st !== "object") throw new SourceError("getStreets: пустой список");
      this.streetsCache = {};
      for (const [c, v] of Object.entries(st)) {
        this.streetsCache[c] = (Array.isArray(v) ? v : Object.values(v || {})).filter((x) => typeof x === "string") as string[];
      }
    }
    return this.streetsCache;
  }

  async houses(city: string, street: string): Promise<Record<string, any>> {
    const key = `${city}|${street}`;
    if (!this.housesCache.has(key)) {
      const data = (await this.ajax([
        ["method", "getHomeNum"],
        ["data[0][name]", "city"], ["data[0][value]", city],
        ["data[1][name]", "street"], ["data[1][value]", street],
        ["data[2][name]", "house_num"], ["data[2][value]", ""],
      ])).data;
      if (!data || typeof data !== "object") throw new SourceError("getHomeNum: нет data");
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(data)) if (k !== "-" && v && typeof v === "object") out[k] = v;
      this.housesCache.set(key, out);
    }
    return this.housesCache.get(key)!;
  }

  async close() {
    try {
      await this.browser?.close();
    } catch { /* уже закрыт */ }
  }
}
