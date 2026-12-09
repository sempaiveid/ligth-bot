import { DEFAULT_CITY, UA, WEATHER_LAT, WEATHER_LON } from "./config";
import { normCity } from "./address";
import type { Store } from "./store";

const WMO: Record<number, [string, string]> = {
  0: ["☀️", "ясно"], 1: ["🌤", "в основном ясно"], 2: ["⛅", "переменная облачность"], 3: ["☁️", "пасмурно"],
  45: ["🌫", "туман"], 48: ["🌫", "туман с изморозью"], 51: ["🌦", "слабая морось"], 53: ["🌦", "морось"],
  55: ["🌧", "сильная морось"], 56: ["🌧", "ледяная морось"], 57: ["🌧", "ледяная морось"],
  61: ["🌦", "небольшой дождь"], 63: ["🌧", "дождь"], 65: ["🌧", "сильный дождь"], 66: ["🌧", "ледяной дождь"],
  67: ["🌧", "сильный ледяной дождь"], 71: ["🌨", "небольшой снег"], 73: ["🌨", "снег"], 75: ["❄️", "сильный снег"],
  77: ["🌨", "снежная крупа"], 80: ["🌦", "кратковременный дождь"], 81: ["🌧", "ливни"], 82: ["⛈", "сильные ливни"],
  85: ["🌨", "снегопад"], 86: ["❄️", "сильный снегопад"], 95: ["⛈", "гроза"], 96: ["⛈", "гроза с градом"],
  99: ["⛈", "сильная гроза с градом"],
};
const ODESA: [number, number, string] = [46.4825, 30.7233, "Одеса"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export let httpJson = async (url: string, params: Record<string, any>): Promise<any> => {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const r = await fetch(`${url}?${q}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
export const setHttpJson = (f: typeof httpJson) => { httpJson = f; };

async function place(store: Store, city: string): Promise<[number, number, string]> {
  if (WEATHER_LAT && WEATHER_LON) return [Number(WEATHER_LAT), Number(WEATHER_LON), ""];
  const key = normCity(city || DEFAULT_CITY);
  const cached = await store.hget("meta", `geo:${key}`);
  if (cached) return JSON.parse(cached);
  try {
    const res: any[] = (await httpJson("https://geocoding-api.open-meteo.com/v1/search",
      { name: key, count: 20, language: "uk", countryCode: "UA" })).results || [];
    res.sort((a, b) => Number(!String(a.admin1 || "").toLowerCase().includes("одес")) -
      Number(!String(b.admin1 || "").toLowerCase().includes("одес")) || (b.population || 0) - (a.population || 0));
    const geo: [number, number, string] = res.length ? [res[0].latitude, res[0].longitude, res[0].name || key] : ODESA;
    await store.hset("meta", { [`geo:${key}`]: JSON.stringify(geo) });
    return geo;
  } catch (e) {
    console.log("геокодер:", String(e));
    return ODESA;
  }
}

const temp = (x: number) => { const v = Math.round(x); return v > 0 ? `+${v}°` : v < 0 ? `−${-v}°` : "0°"; };

// Прогноз хранится в базе (хэш "wx", поле "<город>|<день>"). Проверка раз в 15 минут обновляет его раз в час,
// поэтому ответы на «Погода» и утренняя сводка берут его из базы, а не с Open-Meteo.
const WX_REFRESH_MIN = 60, WX_MAX_AGE_MIN = 180;

async function forecast(store: Store, city: string, day: string, maxAgeMin: number): Promise<{ w: any; name: string }> {
  const [lat, lon, name] = await place(store, city);
  const field = `${normCity(city || DEFAULT_CITY)}|${day}`;
  try {
    const c = JSON.parse((await store.hget("wx", field)) || "null");
    if (c && Date.now() - c.at < maxAgeMin * 60000) return { w: c.w, name };
  } catch { /* битая запись — перекачаем */ }
  const w = await httpJson("https://api.open-meteo.com/v1/forecast", {
    latitude: lat, longitude: lon, timezone: "Europe/Kyiv", wind_speed_unit: "ms", start_date: day, end_date: day,
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max," +
      "wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset",
    hourly: "temperature_2m,precipitation_probability,weather_code",
  });
  await store.hset("wx", { [field]: JSON.stringify({ at: Date.now(), w }) });
  return { w, name };
}

/** Для проверки по расписанию: обновить прогноз в базе, если ему больше часа. Старые дни удаляет. */
export async function warmWeather(store: Store, city: string, day: string) {
  try {
    await forecast(store, city, day, WX_REFRESH_MIN);
    const old = Object.keys(await store.hgetall("wx")).filter((f) => (f.split("|")[1] || "") < day);
    if (old.length) await store.hdel("wx", ...old);
  } catch (e) {
    console.log("погода (фон):", String(e));
  }
}

export async function weatherText(store: Store, city: string, day: string, fromHour = 0): Promise<string> {
  let w: any, name: string;
  try {
    ({ w, name } = await forecast(store, city, day, WX_MAX_AGE_MIN));
  } catch (e) {
    console.log("погода:", String(e));
    return "🌡 Погоду получить не удалось.";
  }
  const d: Record<string, any> = {};
  for (const [k, v] of Object.entries(w.daily || {})) d[k] = Array.isArray(v) ? v[0] : null;
  const hr = w.hourly || {};
  const byHour: Record<number, { t: number | null; p: number | null }> = {};
  (hr.time || []).forEach((ts: string, i: number) => {
    byHour[Number(ts.slice(11, 13))] = { t: hr.temperature_2m?.[i] ?? null, p: hr.precipitation_probability?.[i] ?? null };
  });
  const [emoji, desc] = WMO[d.weather_code] || ["🌡", "—"];
  const lines = [`${emoji} <b>Погода</b>${name ? ` · ${esc(name)}` : ""}: ${desc}`];
  if (d.temperature_2m_min != null && d.temperature_2m_max != null) {
    const pts = ([["утром", 8], ["днём", 14], ["вечером", 20]] as const)
      .filter(([, h]) => byHour[h]?.t != null).map(([n, h]) => `${n} ${temp(byHour[h].t!)}`);
    lines.push(`🌡 от ${temp(d.temperature_2m_min)} до ${temp(d.temperature_2m_max)}${pts.length ? " · " + pts.join(", ") : ""}`);
  }
  const prob = d.precipitation_probability_max || 0, rain = d.precipitation_sum || 0;
  if (prob >= 30 || rain >= 0.5) {
    const wet: number[] = [];
    for (let h = fromHour; h < 24; h++) if ((byHour[h]?.p || 0) >= 50) wet.push(h);
    const spans: string[] = [];
    for (let i = 0; i < wet.length;) {
      let j = i;
      while (j + 1 < wet.length && wet[j + 1] === wet[j] + 1) j++;
      spans.push(`${String(wet[i]).padStart(2, "0")}:00–${String(wet[j] + 1).padStart(2, "0")}:00`);
      i = j + 1;
    }
    let txt = `☔ Осадки: вероятность ${prob}%`;
    if (rain) txt += `, ${rain.toFixed(1).replace(".", ",")} мм`;
    if (spans.length) txt += " · скорее всего " + spans.slice(0, 3).join(", ");
    lines.push(txt);
  }
  if (d.wind_speed_10m_max != null) {
    lines.push(`💨 Ветер до ${Math.round(d.wind_speed_10m_max)} м/с` + (d.wind_gusts_10m_max ? `, порывы до ${Math.round(d.wind_gusts_10m_max)}` : ""));
  }
  if (d.sunrise && d.sunset) lines.push(`🌅 ${String(d.sunrise).slice(11, 16)} · 🌇 ${String(d.sunset).slice(11, 16)}`);
  return lines.join("\n");
}
