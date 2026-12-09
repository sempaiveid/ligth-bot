// npx tsx scripts/sample-card.ts → /tmp/card-*.png (образец картинки)
import { writeFile } from "fs/promises";
import { renderCard } from "../lib/card";

const day = (off: [number, number][], maybe: [number, number][] = []) => {
  const s = Array(48).fill("1");
  for (const [a, b] of off) for (let i = a * 2; i < b * 2; i++) s[i] = "0";
  for (const [a, b] of maybe) for (let i = a * 2; i < b * 2; i++) s[i] = "?";
  return s.join("");
};
(async () => {
  const t0 = Date.now();
  const png = await renderCard({
    title: "Очередь 5.1", subtitle: "Лиманка, Перлинна 1/А",
    status: { on: true, text: "Свет есть · до 22:00" },
    days: [
      { label: "Сегодня", sub: "ср 09.12", slots: day([[10.5, 14.5], [22, 24]], [[14.5, 15]]), nowMin: 21 * 60 + 20 },
      { label: "Завтра", sub: "чт 10.12", slots: day([[8, 10], [17, 20.5]]) },
    ],
    foot: "обновлено 21:15",
  });
  await writeFile("/tmp/card-sample.png", png);
  console.log("готово за", Date.now() - t0, "мс,", png.length, "байт");
  const t1 = Date.now();
  const png2 = await renderCard({
    title: "Очередь 2.2", status: { on: false, text: "Нет света · до 14:30" },
    days: [{ label: "Сегодня", sub: "ср 09.12", slots: day([[12, 14.5]]), nowMin: 13 * 60 + 5 }, { label: "Завтра", sub: "чт 10.12", slots: null }],
    foot: "обновлено 13:00",
  });
  await writeFile("/tmp/card-sample2.png", png2);
  console.log("вторая за", Date.now() - t1, "мс");
})();
