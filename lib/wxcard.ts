// Картинка погоды на день: иконка, температура, по часам (каждые 3 ч), ветер, восход/закат. Данные Open-Meteo (CC BY 4.0).
import { box, C, renderEl, txt, type El } from "./card";
import { temp, wmo, type WxInfo } from "./weather";

const W = 1080, PAD = 56, INNER = 28;
const COLD = "#e2e8f0", SUN = "#fbbf24", RAIN = "#60a5fa", CLOUD = "#cbd5e1", CLOUD_DARK = "#94a3b8";

type Kind = "clear" | "partly" | "cloudy" | "fog" | "rain" | "snow" | "storm";
function kindOf(code: number | null | undefined): Kind {
  const c = Number(code);
  if (c === 0 || c === 1) return "clear";
  if (c === 2) return "partly";
  if (c === 3) return "cloudy";
  if (c === 45 || c === 48) return "fog";
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) return "snow";
  if (c >= 95) return "storm";
  if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82)) return "rain";
  return "cloudy";
}

// --- SVG-иконки (рисуем сами: эмодзи в картинке satori без отдельных файлов не показывает)
const svgEl = (type: string, props: Record<string, any>) => ({ type, props });
const sun = (cx: number, cy: number, r: number) => [
  ...[0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
    const rad = (a * Math.PI) / 180, r1 = r + 5, r2 = r + 11;
    return svgEl("line", { x1: cx + r1 * Math.cos(rad), y1: cy + r1 * Math.sin(rad), x2: cx + r2 * Math.cos(rad), y2: cy + r2 * Math.sin(rad),
      stroke: SUN, strokeWidth: 4, strokeLinecap: "round" });
  }),
  svgEl("circle", { cx, cy, r, fill: SUN }),
];
const moon = (cx: number, cy: number, r: number) => [
  svgEl("path", { d: `M ${cx + r * 0.35} ${cy - r} A ${r} ${r} 0 1 0 ${cx + r} ${cy + r * 0.45} A ${r * 0.8} ${r * 0.8} 0 1 1 ${cx + r * 0.35} ${cy - r} Z`,
    fill: "#e5e7eb" }),
];
const cloud = (dx: number, dy: number, fill: string) => [
  svgEl("circle", { cx: 22 + dx, cy: 38 + dy, r: 10, fill }),
  svgEl("circle", { cx: 34 + dx, cy: 31 + dy, r: 13, fill }),
  svgEl("circle", { cx: 46 + dx, cy: 39 + dy, r: 9, fill }),
  svgEl("rect", { x: 14 + dx, y: 38 + dy, width: 40, height: 11, rx: 5.5, fill }),
];
const drops = (color: string, snow = false) => [22, 33, 44].map((x) => (snow
  ? svgEl("circle", { cx: x, cy: 57, r: 3.2, fill: color })
  : svgEl("line", { x1: x, y1: 53, x2: x - 3, y2: 61, stroke: color, strokeWidth: 3.5, strokeLinecap: "round" })));

function icon(code: number | null | undefined, size: number, night = false): El {
  const k = kindOf(code);
  let parts: any[] = [];
  if (k === "clear") parts = night ? moon(32, 32, 16) : sun(32, 32, 13);
  else if (k === "partly") parts = [...(night ? moon(24, 22, 11) : sun(24, 22, 10)), ...cloud(4, 6, CLOUD)];
  else if (k === "cloudy") parts = [...cloud(-6, -4, CLOUD_DARK), ...cloud(2, 4, CLOUD)];
  else if (k === "fog") parts = [...cloud(0, -6, CLOUD), ...[48, 55, 62].map((y) =>
    svgEl("line", { x1: 12, y1: y, x2: 52, y2: y, stroke: CLOUD_DARK, strokeWidth: 3.5, strokeLinecap: "round" }))];
  else if (k === "rain") parts = [...cloud(0, -6, CLOUD), ...drops(RAIN)];
  else if (k === "snow") parts = [...cloud(0, -6, CLOUD), ...drops(COLD, true)];
  else parts = [...cloud(0, -6, CLOUD_DARK), svgEl("polygon", { points: "34,44 26,56 33,56 29,66 42,51 35,51 39,44", fill: SUN })];
  return { type: "svg", props: { width: size, height: size, viewBox: "0 0 64 64", style: {}, children: parts } } as any;
}

const hhToMin = (s: string) => (s ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) : NaN);

export type WxCard = { info: WxInfo; dayLabel: string; nowHour?: number };

export function weatherElement({ info: x, dayLabel, nowHour }: WxCard): El {
  const sr = hhToMin(x.sunrise), ss = hhToMin(x.sunset);
  const isNight = (h: number) => Number.isFinite(sr) && Number.isFinite(ss) && (h * 60 + 30 < sr || h * 60 + 30 > ss);
  const range = x.tmin != null && x.tmax != null ? `${temp(x.tmin)} … ${temp(x.tmax)}` : "—";
  const desc = wmo(x.code)[1];
  const colW = (W - 2 * PAD - 2 * INNER) / 8;
  const cols = [0, 3, 6, 9, 12, 15, 18, 21].map((h) => {
    const hr = x.hours[h] || x.hours[h + 1] || { t: null, p: null, code: null };
    const past = nowHour != null && h + 3 <= nowHour;
    const wet = (hr.p || 0) >= 30;
    return box({ width: colW, flexDirection: "column", alignItems: "center", opacity: past ? 0.38 : 1 },
      txt(String(h).padStart(2, "0"), { color: C.dim, fontSize: 24 }),
      box({ marginTop: 8 }, icon(hr.code ?? x.code, 66, isNight(h))),
      txt(hr.t != null ? temp(hr.t) : "—", { color: C.text, fontSize: 34, fontWeight: 700, marginTop: 6 }),
      txt(hr.p != null ? `${hr.p}%` : "", { color: wet ? RAIN : C.dim, fontSize: 24, fontWeight: wet ? 600 : 400, marginTop: 4 }));
  });
  const chipTexts = wxChips(x);
  const chip = (s: string) => txt(s, { color: C.muted, background: C.panel, fontSize: 24, padding: "10px 18px", borderRadius: 999, marginRight: 12, marginTop: 12 });
  const chips = chipTexts.map(chip);

  return box({ flexDirection: "column", width: W, height: wxHeight(x), padding: `${PAD - 8}px ${PAD}px`, fontFamily: "Inter",
    backgroundColor: C.bg, backgroundImage: "linear-gradient(160deg, #0f1a30 0%, #0b1220 55%, #0a0f1c 100%)" },
  box({ justifyContent: "space-between", alignItems: "center" },
    box({ flexDirection: "column" },
      txt("ЕСТЬ СВЕТ? · ПОГОДА", { color: C.dim, fontSize: 20, fontWeight: 600, letterSpacing: 2 }),
      txt(x.name || "Погода", { color: C.text, fontSize: 60, fontWeight: 700, marginTop: 10 }),
      txt(dayLabel, { color: C.muted, fontSize: 30, marginTop: 4 })),
    icon(x.code, 170, false)),
  box({ alignItems: "baseline", marginTop: 18 },
    txt(range, { color: C.text, fontSize: 88, fontWeight: 700 }),
    txt(desc, { color: C.muted, fontSize: 32, marginLeft: 24 })),
  box({ flexDirection: "column", background: C.panel, borderRadius: 28, padding: `26px ${INNER}px 22px`, marginTop: 22 },
    box({}, cols)),
  box({ flexWrap: "wrap", marginTop: 8 }, chips),
  box({ justifyContent: "flex-end", marginTop: "auto" }, txt("Данные: Open-Meteo.com", { color: C.dim, fontSize: 20 })));
}

function wxChips(x: WxInfo): string[] {
  return [
    x.wind != null ? `Ветер до ${Math.round(x.wind)} м/с${x.gusts ? `, порывы ${Math.round(x.gusts)}` : ""}` : "",
    x.prob || x.rain ? `Осадки ${x.prob}%${x.rain ? ` · ${x.rain.toFixed(1).replace(".", ",")} мм` : ""}` : "Без осадков",
    x.sunrise && x.sunset ? `Восход ${x.sunrise} · закат ${x.sunset}` : "",
  ].filter(Boolean);
}
// чипы в одну строку или в две — по примерной ширине текста
const wxHeight = (x: WxInfo) => (wxChips(x).reduce((a, s) => a + s.length * 12.6 + 48, 0) > W - 2 * PAD - 30 ? 846 : 784);

export const renderWeatherCard = (c: WxCard) => renderEl(weatherElement(c), W, wxHeight(c.info));
