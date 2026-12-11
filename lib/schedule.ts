import { addDays, diffDays, hhmm, localToMs, parts, weekday } from "./time";

// Каждый час — два получаса: '1' свет есть, '0' света нет, '?' возможно отключение
const HOUR: Record<string, string> = {
  yes: "11", no: "00", first: "01", second: "10", maybe: "??", mfirst: "?1", msecond: "1?",
};
export const WD = ["пн", "вт", "ср", "чт", "пт", "сб", "нд"];

export type Sched = Record<string, string>; // дата → 48 символов
export type Interval = { s: number; e: number; k: string };

export function normGroup(g: string): string {
  const m = String(g).match(/(\d+(?:\.\d+)?)/);
  return m ? `GPV${m[1]}` : String(g).trim();
}
export const showGroup = (g: string) => String(g).replace("GPV", "");

/** fact.data: ключ — полночь по Киеву (unix сек) → график всех очередей. */
export function factDays(fact: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, day] of Object.entries(fact?.data || {})) {
    const ts = Number(k);
    if (!Number.isFinite(ts) || !day || typeof day !== "object") continue;
    out[parts((ts + 3 * 3600) * 1000).date] = day;
  }
  return out;
}

export function daySlots(day: any, group: string): string | null {
  const g = day?.[group];
  if (!g || typeof g !== "object") return null;
  let s = "";
  for (let h = 1; h <= 24; h++) s += HOUR[String(g[String(h)] ?? "yes").toLowerCase()] ?? "??";
  return s;
}

export function groupDays(fact: any, group: string, todayDate: string): Sched {
  const out: Sched = {};
  for (const [d, day] of Object.entries(factDays(fact))) {
    if (diffDays(d, todayDate) < 0) continue;
    const slots = daySlots(day, group);
    if (slots !== null) out[d] = slots;
  }
  return out;
}

export function intervals(slots: string): [number, number, string][] {
  const res: [number, number, string][] = [];
  let i = 0;
  while (i < slots.length) {
    let j = i;
    while (j < slots.length && slots[j] === slots[i]) j++;
    if (slots[i] === "0" || slots[i] === "?") res.push([i, j, slots[i]]);
    i = j;
  }
  return res;
}

export const tIdx = (i: number) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;

export function fmtDur(minutes: number): string {
  const total = Math.round(minutes);
  const h = Math.floor(total / 60), m = total % 60;
  if (h && m === 30) return `${h},5 год`;
  if (h && m) return `${h} год ${m} хв`;
  return h ? `${h} год` : `${m} хв`;
}

export function dayTitle(d: string, todayDate: string): string {
  const rel = ({ 0: "Сьогодні", 1: "Завтра" } as Record<number, string>)[diffDays(d, todayDate)];
  const base = `${WD[weekday(d)]} ${d.slice(8, 10)}.${d.slice(5, 7)}`;
  return rel ? `${rel}, ${base}` : base;
}

export function relDay(d: string, todayDate: string): string {
  const rel = ({ 0: "сьогодні", 1: "завтра" } as Record<number, string>)[diffDays(d, todayDate)];
  return rel || `${WD[weekday(d)]} ${d.slice(8, 10)}.${d.slice(5, 7)}`;
}

const cell = (a: string, b: string) =>
  a === "1" && b === "1" ? "🟩" : a === "0" && b === "0" ? "🟥" : a === "0" || b === "0" ? "🟧" : "🟨";

/** Сутки цветными квадратами: 3 строки по 8 часов (влезает даже при крупном шрифте). */
export function bar(slots: string): string {
  const c: string[] = [];
  for (let h = 0; h < 24; h++) c.push(cell(slots[2 * h], slots[2 * h + 1]));
  return [0, 8, 16].map((h) => `<code>${String(h).padStart(2, "0")}</code> ${c.slice(h, h + 8).join("")}`).join("\n");
}
export const LEGEND = "<i>🟩 є · 🟥 нема · 🟧 пів години · 🟨 можливо</i>";

/** День списком отключений. withBar — ещё и квадратиками (когда к сообщению нет картинки). */
export function fmtDay(slots: string | null | undefined, d: string, todayDate: string, title = true, withBar = true): string {
  const lines = title ? [`📅 <b>${dayTitle(d, todayDate)}</b>`] : [];
  if (!slots) return [...lines, "⏳ ДТЕК ще не опублікував графік"].join("\n");
  if (withBar) lines.push(bar(slots));
  const ivs = intervals(slots);
  const off = ivs.filter(([, , k]) => k === "0").reduce((a, [s, e]) => a + (e - s), 0) * 30;
  if (!off) lines.push("🟢 Відключень немає");
  for (const [s, e, k] of ivs) {
    lines.push(k === "0" ? `🔴 <b>${tIdx(s)}–${tIdx(e)}</b> · ${fmtDur((e - s) * 30)}` : `🟡 ${tIdx(s)}–${tIdx(e)} · можливо`);
  }
  if (off) lines.push(`⏱ Без світла ${fmtDur(off)} з 24 год`);
  return lines.join("\n");
}

export function shortDay(slots: string): string {
  return intervals(slots).filter(([, , k]) => k === "0").map(([s, e]) => `${tIdx(s)}–${tIdx(e)}`).join(", ") || "без відключень";
}

/** Интервалы с реальным временем, склеенные через полночь. */
export function timeline(sched: Sched): Interval[] {
  const res: Interval[] = [];
  for (const d of Object.keys(sched || {}).sort()) {
    const slots = sched[d];
    if (!slots) continue;
    const midnight = localToMs(d);
    for (let i = 0; i < slots.length; i++) {
      const s = midnight + i * 30 * 60000, e = s + 30 * 60000, k = slots[i];
      const last = res[res.length - 1];
      if (last && last.k === k && last.e === s) last.e = e;
      else res.push({ s, e, k });
    }
  }
  return res.filter((x) => x.k === "0" || x.k === "?");
}

export function fmtEnd(e: number, refDate: string): string {
  const p = parts(e);
  const days = diffDays(p.date, refDate);
  if (days === 1 && p.h === 0 && p.mi === 0) return "24:00";
  return hhmm(e) + (days >= 1 ? " (завтра)" : "");
}

export function isUnscheduled(subType: string): boolean {
  const s = (subType || "").toLowerCase();
  return ["екстрен", "аварі", "планов", "ремонт", "экстрен", "авари"].some((w) => s.includes(w));
}

export function horizonOf(sched: Sched): number {
  const days = Object.keys(sched || {}).sort();
  return days.length ? localToMs(addDays(days[days.length - 1], 1)) : 0;
}

/** Что поменялось в отключениях дня — по-людски: новые, отменённые, сдвинутые. */
export function diffDay(oldSlots: string, newSlots: string): string[] {
  const offs = (x: string) => intervals(x).filter(([, , k]) => k === "0").map(([a, b]) => [a, b] as [number, number]);
  const O = offs(oldSlots), N = offs(newSlots);
  const span = ([a, b]: [number, number]) => `${tIdx(a)}–${tIdx(b)}`;
  const overlap = (x: [number, number], y: [number, number]) => x[0] < y[1] && y[0] < x[1];
  const lines: [number, string][] = [];
  const touched = new Set<number>();
  for (const n of N) {
    const hits = O.map((o, i) => [o, i] as const).filter(([o]) => overlap(o, n));
    hits.forEach(([, i]) => touched.add(i));
    if (!hits.length) lines.push([n[0], `🆕 Нове відключення <b>${span(n)}</b>`]);
    else if (!(hits.length === 1 && hits[0][0][0] === n[0] && hits[0][0][1] === n[1])) {
      lines.push([n[0], `✏️ ${hits.map(([o]) => span(o)).join(", ")} → <b>${span(n)}</b>`]);
    }
  }
  O.forEach((o, i) => { if (!touched.has(i)) lines.push([o[0], `✅ Скасували відключення ${span(o)}`]); });
  return lines.sort((a, b) => a[0] - b[0]).map(([, l]) => l);
}

/** Сколько минут без света за день. */
export const offMinutes = (slots: string) =>
  intervals(slots).filter(([, , k]) => k === "0").reduce((a, [s, e]) => a + (e - s), 0) * 30;
