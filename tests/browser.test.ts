// npx tsx tests/browser.test.ts — настоящий puppeteer против локального макета сайта ДТЭК с JS-проверкой
import http from "node:http";
import assert from "node:assert/strict";

const CSRF = "csrf-XYZ";
const FACT = { data: { "1765231200": { "GPV5.1": { "9": "no" } } }, update: "09.12.2026 08:00" };
const seen: string[] = [];
let blockNext = 0; // как на живом сайте: защита иногда отвечает на ajax заглушкой «Request unsuccessful»
const srv = http.createServer((req, res) => {
  const cookies = req.headers.cookie || "";
  if (req.method === "GET") {
    if (!cookies.includes("js_ok=1")) { // как Incapsula: обычный запрос получает 403-заглушку
      res.writeHead(403, { "content-type": "text/html" });
      return res.end("<html>Incapsula incident<script>document.cookie='js_ok=1; path=/';setTimeout(()=>location.reload(),300)</script></html>");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "sess=abc; Path=/" });
    return res.end(`<html><head><meta name="csrf-token" content="${CSRF}"></head><body><script>var DisconSchedule={};
DisconSchedule.fact = ${JSON.stringify(FACT)}
fetch('/ua/ajax', {method: 'POST', body: 'method=getCekText', headers: {'X-CSRF-Token': '${CSRF}',
  'Content-Type': 'application/x-www-form-urlencoded'}});
</script></body></html>`);
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const f = Object.fromEntries(new URLSearchParams(body));
    const ok = req.headers["x-csrf-token"] === CSRF && cookies.includes("sess=abc");
    if (f.method !== "getCekText" && blockNext > 0) {
      blockNext--;
      seen.push(`${f.method}:blocked`);
      res.writeHead(403, { "content-type": "text/html" });
      return res.end("<html>Request unsuccessful. Incapsula incident ID: 1-2</html>");
    }
    seen.push(`${f.method}:${ok}`);
    res.writeHead(ok ? 200 : 419, { "content-type": "application/json" });
    if (!ok) return res.end('{"message":"CSRF"}');
    res.end(JSON.stringify(f.method === "getStreets" ? { result: true, streets: { "с. Лиманка": ["вул. Перлинна"] } }
      : { result: true, data: { "1/А": { sub_type_reason: ["GPV5.1"] } } }));
  });
});

srv.listen(0, async () => {
  const port = (srv.address() as any).port;
  process.env.DTEK_BASE = `http://127.0.0.1:${port}`;
  const { Dtek } = await import("../lib/dtek");
  const { resolveText } = await import("../lib/address");
  for (const mode of (process.argv[2] || "chrome,sparticuz").split(",")) {
    seen.length = 0;
    if (mode === "chrome") process.env.CHROME_PATH = "/usr/bin/google-chrome"; else delete process.env.CHROME_PATH;
    const t0 = Date.now();
    const d = new Dtek();
    try {
      assert.ok(await d.ready(), d.err);
      assert.equal(d.name, "сайт ДТЕК (браузер)");
      const res = await resolveText(d, "Лиманка", "Перлинна", "1а");
      assert.deepEqual(res, { city: "с. Лиманка", street: "вул. Перлинна", house: "1/А" });
      console.log(`${mode}: ок за ${((Date.now() - t0) / 1000).toFixed(1)} с`, seen);
      // защита заблокировала запрос — открываем страницу заново и повторяем
      seen.length = 0; blockNext = 1;
      const hs = await d.houses("с. Лиманка", "вул. Інша", true);
      assert.ok(hs["1/А"], JSON.stringify(hs));
      assert.deepEqual(seen.filter((x) => !x.startsWith("getCekText")), ["getHomeNum:blocked", "getHomeNum:true"]);
      console.log("  блокировка → страница заново → ок", seen);
      // браузер закрыли после общего захода, а запрос понадобился (например, новый адрес) — откроется снова
      await d.close();
      const hs2 = await d.houses("с. Лиманка", "вул. Третя", true);
      assert.ok(hs2["1/А"], JSON.stringify(hs2));
      console.log("  после закрытия браузер открылся снова — ок");
      await d.close();
      console.log("  процессор Chromium:", d.lastBrowser);
      assert.ok(d.lastBrowser && d.lastBrowser.cpuMs !== null && d.lastBrowser.cpuMs > 0, "процессорное время браузера измерено");
      // кэш в базе: второй клиент с той же базой берёт справочник и дома без сайта и без браузера
      const { MemoryStore } = await import("../lib/store");
      const store = new MemoryStore();
      const d1 = new Dtek(store); await d1.streets(); await d1.houses("с. Лиманка", "вул. Перлинна"); await d1.close();
      seen.length = 0;
      const t1 = Date.now();
      const d2 = new Dtek(store);
      const r2 = await resolveText(d2, "Лиманка", "Перлинна", "1а");
      assert.equal(r2.house, "1/А");
      assert.deepEqual(seen, [], "без запросов к сайту");
      assert.equal(d2.name.includes("браузер"), false);
      console.log(`  из базы: ${Date.now() - t1} мс, без сайта и браузера`);
      await d2.close();
    } catch (e: any) {
      console.log(`${mode}: ОШИБКА`, e?.message || e);
    } finally {
      await d.close();
    }
  }
  srv.close();
});
