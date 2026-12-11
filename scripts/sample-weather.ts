// npx tsx scripts/sample-weather.ts → /tmp/wx-*.png (образцы картинки погоды)
import { writeFile } from "fs/promises";
import { renderWeatherCard } from "../lib/wxcard";
import type { WxInfo } from "../lib/weather";

const hours = (codes: number[], temps: number[], probs: number[]) => {
  const h: WxInfo["hours"] = {};
  for (let i = 0; i < 24; i++) h[i] = { t: temps[Math.floor(i / 3)], p: probs[Math.floor(i / 3)], code: codes[Math.floor(i / 3)] };
  return h;
};
(async () => {
  const base = { name: "Лиманка", day: "2026-12-10", sunrise: "07:41", sunset: "16:14" };
  const a: WxInfo = { ...base, code: 2, desc: "", emoji: "", tmin: -3, tmax: 4, prob: 10, rain: 0, wind: 5, gusts: 9,
    hours: hours([0, 1, 2, 2, 3, 2, 1, 0], [-2, -3, -2, 1, 4, 3, 0, -1], [0, 0, 5, 10, 10, 5, 0, 0]) };
  const b: WxInfo = { ...base, code: 63, desc: "", emoji: "", tmin: 2, tmax: 7, prob: 80, rain: 6.4, wind: 9, gusts: 15,
    hours: hours([3, 3, 61, 63, 63, 80, 3, 71], [3, 2, 3, 5, 7, 6, 4, 2], [20, 30, 60, 80, 80, 70, 40, 30]) };
  let t = Date.now();
  await writeFile("/tmp/wx-a.png", await renderWeatherCard({ info: a, dayLabel: "Сьогодні · чт 10.12", nowHour: 10 }));
  console.log("a", Date.now() - t, "мс"); t = Date.now();
  await writeFile("/tmp/wx-b.png", await renderWeatherCard({ info: b, dayLabel: "Сегодня · пт 11.12" }));
  console.log("b", Date.now() - t, "мс");
})();
