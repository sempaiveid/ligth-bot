import { createHash } from "crypto";
import { DEFAULT_CITY } from "./config";
import type { Dtek } from "./dtek";
import { normGroup } from "./schedule";

export class AddressError extends Error {}

const RU2UA: Record<string, string> = { "ы": "и", "э": "е", "ё": "е", "ъ": "", "’": "", "'": "", "ʼ": "", "`": "" };
const CITY_WORDS = new Set(["м", "місто", "город", "г", "с", "село", "смт", "с-ще", "селище", "сщ", "сел"]);
const STREET_WORDS = new Set(["вул", "вулиця", "улица", "ул", "пров", "провулок", "переулок", "пер", "просп",
  "проспект", "пр-т", "бульв", "бульвар", "б-р", "пл", "площа", "площадь", "узвіз", "спуск", "тупик", "туп",
  "проїзд", "проезд", "дорога", "шосе", "шоссе", "набережна", "наб", "алея", "мкр", "мікрорайон", "ж/м",
  "масив", "квартал", "кв-л"]);
const HOUSE_LAT: Record<string, string> = { a: "а", b: "б", v: "в", g: "г", d: "д", e: "е", c: "с", k: "к", o: "о", p: "р", x: "х" };

const tr = (s: string, map: Record<string, string>) => [...s].map((c) => (c in map ? map[c] : c)).join("");

function norm(s: string, drop: Set<string>): string {
  const t = tr(String(s).toLowerCase(), RU2UA).replace(/\(.*?\)/g, " ");
  return t.split(/[\s.,]+/).filter((w) => w && !drop.has(w)).join(" ");
}
export const normCity = (s: string) => norm(s, CITY_WORDS);
export const normStreet = (s: string) => norm(s, STREET_WORDS);
export function normHouse(s: string): string {
  const t = tr(String(s).toLowerCase(), HOUSE_LAT).replace(/[\s\-–_]/g, "");
  return t.replace(/(?<=\d)[/\\](?=[^\d/\\])/g, ""); // «1/А» == «1а», но «1/1» ≠ «11»
}

/** Похожесть строк как difflib.SequenceMatcher.ratio() (Ratcliff/Obershelp). */
export function ratio(a: string, b: string): number {
  if (!a.length && !b.length) return 1;
  const m = (x: string, y: string): number => {
    if (!x || !y) return 0;
    let best = 0, bi = 0, bj = 0;
    const prev = new Array(y.length + 1).fill(0);
    for (let i = 1; i <= x.length; i++) {
      let diag = 0;
      for (let j = 1; j <= y.length; j++) {
        const tmp = prev[j];
        prev[j] = x[i - 1] === y[j - 1] ? diag + 1 : 0;
        if (prev[j] > best) { best = prev[j]; bi = i - best; bj = j - best; }
        diag = tmp;
      }
    }
    if (!best) return 0;
    return best + m(x.slice(0, bi), y.slice(0, bj)) + m(x.slice(bi + best), y.slice(bj + best));
  };
  return (2 * m(a, b)) / (a.length + b.length);
}

export function bestMatch(query: string, candidates: string[], normf: (s: string) => string): string[] {
  const q = normf(query);
  const normed = candidates.map((c) => [c, normf(c)] as const);
  const exact = normed.filter(([, n]) => n === q).map(([c]) => c);
  if (exact.length) return exact;
  const qw = q.split(" ");
  const words = normed.filter(([, n]) => q && (n.split(" ").includes(q) || qw.every((w) => n.split(" ").includes(w)))).map(([c]) => c);
  if (words.length) return words;
  return normed.map(([c, n]) => [ratio(q, n), c] as const).sort((x, y) => y[0] - x[0]).filter(([s]) => s >= 0.82).slice(0, 3).map(([, c]) => c);
}

export function suggestions(query: string, candidates: string[], normf: (s: string) => string, n = 5): string {
  const q = normf(query);
  return candidates.map((c) => [ratio(q, normf(c)), c] as const).sort((x, y) => y[0] - x[0]).slice(0, n).map(([, c]) => c).join(", ");
}

export function matchHouse(q: string, houses: Record<string, any>): string | null {
  const nq = normHouse(q);
  const keys = Object.keys(houses);
  const exact = keys.find((k) => normHouse(k) === nq);
  if (exact) return exact;
  const pref = keys.filter((k) => { const n = normHouse(k); return n.startsWith(nq) && !/[\p{L}\p{N}]/u.test(n.charAt(nq.length)); });
  return pref.length === 1 ? pref[0] : null;
}

export type HouseInfo = { groups: string[]; subType: string; start: string; end: string };
export function houseInfo(rec: any): HouseInfo {
  let reasons = rec?.sub_type_reason || [];
  if (typeof reasons === "string") reasons = [reasons];
  return {
    groups: (reasons as any[]).filter((r) => typeof r === "string" && r.trim()).map(normGroup),
    subType: String(rec?.sub_type || "").trim(),
    start: String(rec?.start_date || "").trim(),
    end: String(rec?.end_date || "").trim(),
  };
}

const HOUSE_RX = /(?:^|\s)(?:буд\.?|будинок|дом|д\.|№)?\s*(\d+\s*[/\-]?\s*[а-яіїєґa-z]?(?:\/\S+)?)$/iu;
export type Parsed =
  | { kind: "group"; group: string } | { kind: "ask_sub"; n: string }
  | { kind: "addr"; city: string; street: string; house: string } | { kind: "need_house" } | null;

export function parseUserText(text: string): Parsed {
  const t = text.trim().replace(/^[.!]+|[.!]+$/g, "").replace(/\s+/g, " ");
  const compact = t.toLowerCase().replace(/ /g, "");
  let m = compact.match(/^(?:черга|чергу|очередь|очереди|група|группа|гпв|gpv)?№?([1-6])[.,]([12])$/);
  if (m) return { kind: "group", group: `GPV${m[1]}.${m[2]}` };
  if (/^(?:черга|чергу|очередь|група|группа)?№?[1-6]$/.test(compact)) return { kind: "ask_sub", n: compact.slice(-1) };
  let parts = t.split(/[,;\n]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length || !/[а-яіїєґa-z]/iu.test(t) || (!/\d/.test(t) && t.split(" ").length === 1)) return null;
  m = parts[parts.length - 1].match(HOUSE_RX);
  if (!m) return { kind: "need_house" };
  const house = m[1].replace(/\s+/g, "");
  const last = parts[parts.length - 1];
  const rest = last.slice(0, m.index).trim();
  parts = [...parts.slice(0, -1), ...(rest ? [rest] : [])];
  if (!parts.length) return { kind: "need_house" };
  return parts.length >= 2
    ? { kind: "addr", city: parts[0], street: parts.slice(1).join(" "), house }
    : { kind: "addr", city: "", street: parts[0], house };
}

export type Resolved = { city: string; street: string; house: string };

/** Находит адрес в базе ДТЭК. Город не указан → Одесса, или первые слова — город. */
export async function resolveText(dtek: Dtek, city: string, street: string, house: string): Promise<Resolved> {
  const [c, s] = await findStreet(dtek, city, street);
  const houses = await dtek.houses(c, s);
  const hk = matchHouse(house, houses);
  if (!hk) {
    const some = Object.keys(houses).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 40).join(", ");
    throw new AddressError(`Нет дома «${house}» на «${s}» (${c}). В базе есть: ${some}`);
  }
  return { city: c, street: s, house: hk };
}

/** Населённый пункт и улица как в справочнике ДТЭК. */
export async function findStreet(dtek: Dtek, city: string, street: string): Promise<[string, string]> {
  const cat = await dtek.streets();
  const keys = Object.keys(cat);
  let explicit = !!city;
  let cities: string[] = [];
  if (explicit) {
    cities = bestMatch(city, keys, normCity);
    if (!cities.length) throw new AddressError(`Не нашёл населённый пункт «${city}». Похожие: ${suggestions(city, keys, normCity)}`);
  } else {
    const words = street.split(" ");
    for (let k = Math.min(3, words.length - 1); k >= 1; k--) { // «Лиманка Перлинна 1а» — без запятых
      const cand = normCity(words.slice(0, k).join(" "));
      const ex = keys.filter((c) => normCity(c) === cand);
      if (ex.length) { cities = ex; street = words.slice(k).join(" "); explicit = true; break; }
    }
    if (!cities.length) cities = keys.filter((c) => normCity(c) === normCity(DEFAULT_CITY));
  }
  let found: [string, string] | null = null;
  for (const c of cities) {
    const m = bestMatch(street, cat[c] || [], normStreet);
    if (m.length) { found = [c, m[0]]; break; }
  }
  if (!found && !explicit) { // нет в Одессе — ищем такую улицу по всей области
    const ns = normStreet(street);
    const hits = keys.filter((c) => (cat[c] || []).some((s) => normStreet(s) === ns));
    if (hits.length === 1) found = [hits[0], cat[hits[0]].find((s) => normStreet(s) === ns)!];
    else if (hits.length > 1) {
      throw new AddressError(`Улица «${street}» есть в нескольких местах: ${hits.slice(0, 8).join(", ")}. ` +
        "Пришли с населённым пунктом, например: «Лиманка, Перлинна, 1а».");
    }
  }
  if (!found) {
    const where = cities[0] || DEFAULT_CITY;
    const sug = cat[where] ? suggestions(street, cat[where], normStreet) : "";
    throw new AddressError(`Не нашёл улицу «${street}» в «${where}». ` + (sug ? `Похожие: ${sug}. ` : "") +
      "Названия — как на сайте ДТЭК, по-украински.");
  }
  return found;
}

export const addrId = (r: Resolved) => createHash("sha1").update(`${r.city}|${r.street}|${r.house}`).digest("hex").slice(0, 10);

export function addrLabel(a: Resolved): string {
  const c = a.city.replace(/^(м\.|с\.|смт\.?|с-ще)\s*/, "").trim();
  const s = a.street.replace(/^(вул\.|вулиця)\s*/, "").trim();
  const base = `${s} ${a.house}`;
  return normCity(c) === normCity(DEFAULT_CITY) ? base : `${c}, ${base}`;
}
