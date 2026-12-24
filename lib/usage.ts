// Учёт процессорного времени. Бесплатный Vercel (Hobby) даёт 4 часа Active CPU в месяц; если их превысить,
// проект останавливают до конца периода. Бот сам меряет, сколько тратит, и реже ходит на сайт ДТЕК, если тратит много.
import type { Store } from "./store";
import { addDays, parts, today } from "./time";

/** Месячный лимит Vercel Hobby. */
export const MONTH_CPU_MS = 4 * 3600e3;
/** Сколько можно тратить в день. По умолчанию 5 минут: ~2,6 часа в месяц, с запасом на то, что не меряем. */
export const dayBudgetMs = () => Number(process.env.CPU_DAY_BUDGET_MIN || 5) * 60000;

let lastCpuMs = 0;   // process.cpuUsage() на момент прошлого учёта в этом экземпляре функции
let browserMs = 0;   // время работы Chromium (отдельный процесс — process.cpuUsage его не видит), ещё не учтённое

export function addBrowserMs(ms: number) {
  if (ms > 0) browserMs += ms;
}

/** Записать потраченное с прошлого учёта: процессор Node (вместе с запуском экземпляра) и время браузера. */
export async function recordUsage(store: Store, t: number) {
  if (process.env.CPU_USAGE_OFF === "1") return;
  const u = process.cpuUsage();
  const total = (u.user + u.system) / 1000;
  const spent = Math.max(0, total - lastCpuMs) + browserMs;
  lastCpuMs = total;
  browserMs = 0;
  if (spent < 1) return;
  try {
    await store.hincrby("usage", `d:${today(t)}`, spent);
  } catch (e: any) {
    console.log("учёт процессора:", String(e?.message || e).slice(0, 200));
  }
}

export type CpuMode = "roomy" | "normal" | "eco" | "strict";
export type CpuInfo = { mode: CpuMode; todayMs: number; last30Ms: number; pace: number; dayBudgetMs: number };

/**
 * Режим по расходу. pace — во сколько раз расход за последние сутки больше дневной нормы.
 * roomy ≤ 0,6 · normal ≤ 1 · eco ≤ 1,6 · strict — больше, или за 30 дней уже 80% месячного лимита.
 */
const ORDER: CpuMode[] = ["roomy", "normal", "eco", "strict"];
const UPPER: Record<CpuMode, number> = { roomy: 0.6, normal: 1, eco: 1.6, strict: Infinity };

export function cpuInfo(usage: Record<string, string>, t: number, prev?: CpuMode): CpuInfo {
  const td = today(t), p = parts(t);
  const frac = (p.h * 60 + p.mi) / 1440;
  const day = (d: string) => Number(usage[`d:${d}`] || 0);
  const todayMs = day(td);
  const budget = dayBudgetMs();
  // последние сутки: сегодня + оставшаяся доля вчерашнего; рано утром — не меньше, чем темп с начала дня
  const last24 = todayMs + day(addDays(td, -1)) * (1 - frac);
  const pace = Math.max(last24 / budget, todayMs / (budget * Math.max(frac, 0.25)));
  let last30Ms = 0;
  for (let i = 0; i < 30; i++) last30Ms += day(addDays(td, -i));
  let mode: CpuMode = ORDER.find((m) => pace <= UPPER[m])!;
  // Запас на возврат: в более частый режим — только когда расход заметно ниже порога, иначе режим «прыгает»
  // туда-сюда на каждой проверке (и частота вместе с ним).
  if (prev && ORDER.indexOf(mode) < ORDER.indexOf(prev)) {
    while (ORDER.indexOf(mode) < ORDER.indexOf(prev) && pace > UPPER[mode] * 0.8) mode = ORDER[ORDER.indexOf(mode) + 1];
  }
  if (last30Ms > MONTH_CPU_MS * 0.8) mode = "strict";
  return { mode, todayMs, last30Ms, pace, dayBudgetMs: budget };
}

/** Как часто ходить на сайт ДТЕК в этом режиме (минуты) и проверять ли перед включениями/отключениями. */
export function siteGap(mode: CpuMode, night: boolean): { gap: number; events: boolean } {
  switch (mode) {
    case "roomy": return { gap: night ? 29 : 0, events: true }; // днём — каждый запуск по расписанию (раз в 15 минут)
    case "normal": return { gap: 29, events: true };
    case "eco": return { gap: 59, events: true };
    default: return { gap: 119, events: false };
  }
}

export const MODE_NAME: Record<CpuMode, string> = {
  roomy: "звичайний (сайт кожні 15 хв, вночі — 30)",
  normal: "ощадний (сайт кожні 30 хв + перед відключеннями)",
  eco: "економний (сайт щогодини + перед відключеннями)",
  strict: "суворий (сайт раз на 2 години)",
};

/** Старые записи учёта больше не нужны. */
export function oldUsageFields(usage: Record<string, string>, t: number): string[] {
  const keep = addDays(today(t), -40);
  return Object.keys(usage).filter((k) => k.startsWith("d:") && k.slice(2) < keep);
}
