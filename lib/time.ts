// Время по Киеву без внешних библиотек. Моменты — epoch ms, даты — "YYYY-MM-DD".
const TZ = "Europe/Kyiv";
const FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
});
const WD: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

export type Parts = { y: number; m: number; d: number; h: number; mi: number; wd: number; date: string };

let nowOverride: number | null = null;
export const setNow = (ms: number | null) => { nowOverride = ms; };
export const now = () => nowOverride ?? Date.now();

export function parts(ms: number): Parts {
  const o: Record<string, string> = {};
  for (const p of FMT.formatToParts(new Date(ms))) o[p.type] = p.value;
  return {
    y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute,
    wd: WD[o.weekday] ?? 0, date: `${o.year}-${o.month}-${o.day}`,
  };
}

function offsetMin(ms: number): number {
  const p = parts(ms);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

/** Местное время Киева → epoch ms. */
export function localToMs(date: string, h = 0, mi = 0): number {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let ms = guess - offsetMin(guess) * 60000;
  const off2 = offsetMin(ms);
  ms = guess - off2 * 60000;
  return ms;
}

export const pad = (n: number) => String(n).padStart(2, "0");
export const hhmm = (ms: number) => { const p = parts(ms); return `${pad(p.h)}:${pad(p.mi)}`; };
export const today = (ms = now()) => parts(ms).date;

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 864e5);
}

export function weekday(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}
