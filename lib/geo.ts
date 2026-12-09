// Адрес по геолокации: точка → OpenStreetMap (Nominatim, обратный геокодер) → улица и дом → справочник ДТЭК.
// Координаты не храним; Nominatim просит не чаще 1 запроса в секунду и понятный User-Agent.
import { AddressError, findStreet, houseInfo, matchHouse, type Resolved } from "./address";
import type { Dtek } from "./dtek";

export type GeoPlace = { city: string; street: string; house: string; display: string };
export type GeoResult =
  | { kind: "addr"; res: Resolved; groups: string[] }
  | { kind: "street"; city: string; street: string; place: GeoPlace }
  | { kind: "none"; place: GeoPlace | null };

const UA = "svet-bot/1.0 (Telegram bot with DTEK Odesa outage schedules; https://ligth-bot.vercel.app)";

export let geoJson = async (url: string): Promise<any> => {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "uk" }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Nominatim HTTP ${r.status}`);
  return r.json();
};
export const setGeoJson = (f: typeof geoJson) => { geoJson = f; };

export async function reverseGeocode(lat: number, lon: number): Promise<GeoPlace | null> {
  const q = new URLSearchParams({ format: "jsonv2", lat: lat.toFixed(6), lon: lon.toFixed(6), zoom: "18", addressdetails: "1", "accept-language": "uk" });
  const j = await geoJson(`https://nominatim.openstreetmap.org/reverse?${q}`);
  const a = j?.address;
  if (!a) return null;
  return {
    city: a.city || a.town || a.village || a.hamlet || a.municipality || a.suburb || "",
    street: a.road || a.pedestrian || a.residential || a.square || "",
    house: String(a.house_number || "").split(/[;,]/)[0].trim(),
    display: [a.road || a.pedestrian || "", a.house_number || "", a.city || a.town || a.village || a.hamlet || ""].filter(Boolean).join(", "),
  };
}

/** Точка → дом в базе ДТЭК (или хотя бы улица — тогда спросим номер дома). */
export async function resolveGeo(dtek: Dtek, place: GeoPlace | null): Promise<GeoResult> {
  if (!place?.street) return { kind: "none", place };
  let st: [string, string] | null = null;
  for (const city of [place.city, ""]) { // сначала с населённым пунктом из карты, потом — как будто его нет
    try { st = await findStreet(dtek, city, place.street); break; } catch (e) { if (!(e instanceof AddressError)) throw e; }
  }
  if (!st) return { kind: "none", place };
  const [c, s] = st;
  if (place.house) {
    const houses = await dtek.houses(c, s);
    const hk = matchHouse(place.house, houses);
    if (hk) return { kind: "addr", res: { city: c, street: s, house: hk }, groups: houseInfo(houses[hk]).groups };
  }
  return { kind: "street", city: c, street: s, place };
}
