// Картинка с графиком отключений (PNG) для Telegram: next/og (satori + resvg), без React — элементы как объекты.
import { readFile } from "fs/promises";
import path from "path";
import { ImageResponse } from "next/og";
import { fmtDur, intervals, tIdx } from "./schedule";

export type CardDay = { label: string; sub: string; slots: string | null; nowMin?: number };
export type CardData = {
  title: string;
  subtitle?: string;
  status?: { on: boolean; text: string };
  days: CardDay[];
  foot?: string;
};

const W = 1080, PAD = 56, INNER = 28, BAR_W = W - 2 * PAD - 2 * INNER, BAR_H = 64;
export const C = {
  bg: "#0b1220", panel: "#131c2e", line: "#1f2a40", text: "#f1f5f9", muted: "#94a3b8", dim: "#64748b",
  on: "#34d399", off: "#fb4f6d", maybe: "#f5b83d", onSoft: "rgba(52,211,153,0.14)", offSoft: "rgba(251,79,109,0.16)",
  maybeSoft: "rgba(245,184,61,0.16)",
};

export type El = { type: string; props: { style: Record<string, any>; children?: any } };
export const box = (style: Record<string, any>, ...children: any[]): El => {
  const kids = children.flat().filter((c) => c !== null && c !== undefined && c !== false && c !== "");
  return { type: "div", props: { style: { display: "flex", ...style }, children: kids.length === 1 ? kids[0] : kids } };
};
export const txt = (s: string, style: Record<string, any> = {}) => box(style, s);

const colorOf = (k: string) => (k === "1" ? C.on : k === "0" ? C.off : C.maybe);

function timeline(slots: string | null, nowMin?: number): El {
  const segs: El[] = [];
  if (!slots) {
    segs.push(box({ width: BAR_W, height: BAR_H, background: C.line, alignItems: "center", justifyContent: "center" },
      txt("ДТЕК ще не опублікував графік", { color: C.muted, fontSize: 26 })));
  } else {
    let i = 0;
    while (i < slots.length) {
      let j = i;
      while (j < slots.length && slots[j] === slots[i]) j++;
      const k = slots[i] === "1" || slots[i] === "0" ? slots[i] : "?";
      segs.push(box({ width: ((j - i) / 48) * BAR_W, height: BAR_H, background: colorOf(k) }));
      i = j;
    }
  }
  // тонкие разделители каждые 3 часа
  const ticks = !slots ? [] : [1, 2, 3, 4, 5, 6, 7].map((n) =>
    box({ position: "absolute", left: (n / 8) * BAR_W - 1, top: 0, width: 2, height: BAR_H, background: "rgba(11,18,32,0.35)" }));
  const now = nowMin != null && slots
    ? [box({ position: "absolute", left: Math.min(BAR_W - 3, Math.max(0, (nowMin / 1440) * BAR_W - 3)), top: -10, width: 6, height: BAR_H + 20,
        background: "#ffffff", borderRadius: 3, boxShadow: "0 0 0 3px rgba(11,18,32,0.9)" })]
    : [];
  const labels = [0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) =>
    txt(String(h).padStart(2, "0"), {
      position: "absolute", left: Math.min(BAR_W - 44, Math.max(0, (h / 24) * BAR_W - 22)), width: 44, justifyContent: "center",
      color: C.dim, fontSize: 22,
    }));
  return box({ flexDirection: "column", width: BAR_W },
    box({ position: "relative", width: BAR_W, height: BAR_H, marginTop: 10 },
      box({ width: BAR_W, height: BAR_H, borderRadius: 16, overflow: "hidden" }, segs),
      ticks, now),
    box({ position: "relative", width: BAR_W, height: 30, marginTop: 10 }, labels));
}

const pill = (s: string, color: string, bg: string) =>
  txt(s, { color, background: bg, fontSize: 26, fontWeight: 600, padding: "8px 18px", borderRadius: 999, marginRight: 12, marginBottom: 12 });

function dayBlock(d: CardDay): El {
  const ivs = d.slots ? intervals(d.slots) : [];
  const offMin = ivs.filter(([, , k]) => k === "0").reduce((a, [s, e]) => a + (e - s), 0) * 30;
  const right = !d.slots ? txt("чекаємо на графік", { color: C.muted, fontSize: 28 })
    : offMin ? txt(`без світла ${fmtDur(offMin)}`, { color: C.off, fontSize: 28, fontWeight: 600 })
      : txt("весь день зі світлом", { color: C.on, fontSize: 28, fontWeight: 600 });
  const pills = !d.slots ? [] : ivs.length
    ? ivs.map(([s, e, k]) => k === "0"
      ? pill(`${tIdx(s)}–${tIdx(e)} · ${fmtDur((e - s) * 30)}`, "#ffb3c0", C.offSoft)
      : pill(`${tIdx(s)}–${tIdx(e)} · можливо`, "#ffd88a", C.maybeSoft))
    : [pill("Відключень немає", "#9ff0cf", C.onSoft)];
  return box({ flexDirection: "column", background: C.panel, borderRadius: 28, padding: `28px ${INNER}px 16px`, marginTop: 24 },
    box({ justifyContent: "space-between", alignItems: "baseline" },
      box({ alignItems: "baseline" },
        txt(d.label, { color: C.text, fontSize: 40, fontWeight: 700 }),
        txt(d.sub, { color: C.muted, fontSize: 28, marginLeft: 14 })),
      right),
    box({ paddingTop: 8 }, timeline(d.slots, d.nowMin)),
    pills.length ? box({ flexWrap: "wrap", paddingTop: 14 }, pills) : null);
}

function legend(): El {
  const dot = (c: string, s: string) => box({ alignItems: "center", marginRight: 26 },
    box({ width: 18, height: 18, borderRadius: 9, background: c, marginRight: 10 }), txt(s, { color: C.muted, fontSize: 24 }));
  return box({ alignItems: "center" }, dot(C.on, "світло"), dot(C.off, "нема світла"), dot(C.maybe, "можливо"),
    box({ alignItems: "center" }, box({ width: 6, height: 22, borderRadius: 3, background: "#fff", marginRight: 10 }),
      txt("зараз", { color: C.muted, fontSize: 24 })));
}

const pillRows = (d: CardDay) => (d.slots ? Math.max(1, Math.ceil(intervals(d.slots).length / 3)) : 0);
export function cardHeight(d: CardData): number {
  const head = d.subtitle ? 190 : 150;
  const days = d.days.reduce((a, x) => a + 24 + 232 + pillRows(x) * 66, 0);
  return head + days + 110;
}

export function cardElement(d: CardData): El {
  const status = d.status
    ? box({ alignItems: "center", background: d.status.on ? C.onSoft : C.offSoft, borderRadius: 999, padding: "12px 22px" },
      box({ width: 16, height: 16, borderRadius: 8, background: d.status.on ? C.on : C.off, marginRight: 12 }),
      txt(d.status.text, { color: d.status.on ? "#9ff0cf" : "#ffb3c0", fontSize: 28, fontWeight: 600 }))
    : null;
  return box({ flexDirection: "column", width: W, height: cardHeight(d), padding: `${PAD - 8}px ${PAD}px`, fontFamily: "Inter",
    backgroundColor: C.bg, backgroundImage: "linear-gradient(160deg, #0f1a30 0%, #0b1220 55%, #0a0f1c 100%)" },
  box({ justifyContent: "space-between", alignItems: "flex-start" },
    box({ flexDirection: "column" },
      txt("Є СВІТЛО? · ДТЕК ОДЕСЬКІ ЕЛЕКТРОМЕРЕЖІ", { color: C.dim, fontSize: 20, fontWeight: 600, letterSpacing: 2 }),
      txt(d.title, { color: C.text, fontSize: 60, fontWeight: 700, marginTop: 10 }),
      d.subtitle ? txt(d.subtitle, { color: C.muted, fontSize: 30, marginTop: 4 }) : null),
    status),
  d.days.map(dayBlock),
  box({ justifyContent: "space-between", alignItems: "center", marginTop: "auto", paddingTop: 24 },
    legend(), d.foot ? txt(d.foot, { color: C.dim, fontSize: 22 }) : null));
}

let fonts: Promise<{ name: string; data: Buffer; weight: 400 | 600 | 700; style: "normal" }[]> | null = null;
const loadFonts = () => (fonts ||= Promise.all(([[400, "Regular"], [600, "SemiBold"], [700, "Bold"]] as const).map(async ([weight, n]) => ({
  name: "Inter", weight, style: "normal" as const,
  data: await readFile(path.join(process.cwd(), "assets", "fonts", `Inter-${n}.otf`)),
}))));

export async function renderEl(el: El, width: number, height: number): Promise<Buffer> {
  const res = new ImageResponse(el as any, { width, height, fonts: (await loadFonts()) as any });
  return Buffer.from(await res.arrayBuffer());
}

export const renderCard = (d: CardData) => renderEl(cardElement(d), W, cardHeight(d));

/** Разогрев (шрифты + wasm) — пока бот ждёт базу, чтобы первая картинка не тормозила ответ. */
let warm: Promise<unknown> | null = null;
export const prewarmCard = () => (warm ||= renderCard({ title: "·", days: [] }).catch(() => { warm = null; }));
