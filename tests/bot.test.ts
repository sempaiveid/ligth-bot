// npx tsx tests/bot.test.ts — сценарии на моках (Redis в памяти, подменённые Telegram/ДТЭК/погода)
process.env.DTEK_BASE = "https://dtek.test";
process.env.TELEGRAM_BOT_TOKEN = "fake";
process.env.CRON_SECRET = "s3cret";
import assert from "node:assert/strict";

const SENT: { uid: string; text: string; silent: boolean; markup?: any; photos?: number; png?: Blob; id?: number }[] = [];
const EDITS: { text: string; markup?: any }[] = [];
const ANSWERS: string[] = [];
const DELETED: number[] = [];
let MID = 5000;
const W: any = { fail: false, fact: null, calls: [] as string[], pages: 0, wx: false, wxCalls: 0 };
const STREETS: Record<string, string[]> = {
  "м. Одеса": ["вул. Дерибасівська", "просп. Шевченка"],
  "с. Лиманка": ["вул. Перлинна", "вул. Архітекторська"],
  "с. Фонтанка": ["вул. Перлинна", "вул. Степова"],
};
const HOUSES: Record<string, Record<string, any>> = {
  "с. Лиманка|вул. Перлинна": { "1": { sub_type_reason: ["GPV2.2"] }, "1/А": { sub_type_reason: ["GPV5.1"] }, "1/Б": { sub_type_reason: ["GPV5.1"] } },
  "м. Одеса|вул. Дерибасівська": { "5": { sub_type_reason: ["GPV3.2"] }, "7": { sub_type_reason: [] } },
  "с. Фонтанка|вул. Перлинна": { "1": { sub_type_reason: ["GPV1.1"] } },
};
const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input);
  if (url.startsWith("https://api.telegram.org/")) {
    const form = init.body instanceof FormData ? init.body : null;
    const p: any = form ? Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string")) : JSON.parse(init.body || "{}");
    if (form) for (const k of ["reply_markup", "media"]) if (p[k]) p[k] = JSON.parse(p[k]);
    const files = form ? [...form.entries()].filter(([, v]) => typeof v !== "string") : [];
    if (url.endsWith("/sendMessage")) SENT.push({ uid: String(p.chat_id), text: p.text, silent: !!p.disable_notification, markup: p.reply_markup });
    if (url.endsWith("/sendPhoto") || url.endsWith("/sendMediaGroup")) {
      assert.ok(files.length >= 1, "картинка должна прийти файлом");
      SENT.push({ uid: String(p.chat_id), text: p.caption || p.media?.[0]?.caption || "", silent: p.disable_notification === "true", markup: p.reply_markup,
        photos: files.length, png: files[0][1] as Blob });
    }
    if (url.endsWith("/editMessageText")) EDITS.push({ text: p.text, markup: p.reply_markup });
    if (url.endsWith("/editMessageCaption")) EDITS.push({ text: "[подпись] " + p.caption, markup: p.reply_markup });
    if (url.endsWith("/answerCallbackQuery")) ANSWERS.push(p.text || "");
    if (url.endsWith("/deleteMessages")) DELETED.push(...p.message_ids);
    if (url.endsWith("/sendMessage") || url.endsWith("/sendPhoto")) {
      const id = ++MID; SENT[SENT.length - 1].id = id;
      return json({ ok: true, result: { message_id: id } });
    }
    if (url.endsWith("/sendMediaGroup")) {
      const ids = files.map(() => ++MID); SENT[SENT.length - 1].id = ids[0];
      return json({ ok: true, result: ids.map((message_id) => ({ message_id })) });
    }
    return json({ ok: true, result: true });
  }
  if (url === "https://dtek.test/ua/shutdowns") {
    W.pages++;
    if (W.fail) return new Response("Forbidden", { status: 403 });
    return new Response(`<html><meta name="csrf-token" content="tok"><script>DisconSchedule.fact = ${JSON.stringify(W.fact)}\n</script>`,
      { headers: { "set-cookie": "sess=abc; Path=/" } });
  }
  if (url === "https://dtek.test/ua/ajax") {
    assert.equal(init.headers["X-CSRF-Token"], "tok");
    assert.match(init.headers.Cookie, /sess=abc/);
    const f = Object.fromEntries(new URLSearchParams(init.body));
    W.calls.push(f.method);
    if (f.method === "getStreets") return json({ result: true, streets: STREETS });
    return json({ result: true, data: structuredClone(HOUSES[`${f["data[0][value]"]}|${f["data[1][value]"]}`] || {}) });
  }
  if (url.includes("api.open-meteo.com/v1/forecast") && W.wx) {
    W.wxCalls++;
    const day = new URL(url).searchParams.get("start_date");
    return json({ daily: { weather_code: [1], temperature_2m_min: [-3], temperature_2m_max: [4], precipitation_sum: [0],
      precipitation_probability_max: [10], wind_speed_10m_max: [5], wind_gusts_10m_max: [9],
      sunrise: [`${day}T07:40`], sunset: [`${day}T16:15`] },
      hourly: { time: Array.from({ length: 24 }, (_, h) => `${day}T${String(h).padStart(2, "0")}:00`),
        temperature_2m: Array.from({ length: 24 }, (_, h) => -3 + Math.round(7 * Math.sin((Math.PI * h) / 24))),
        precipitation_probability: Array.from({ length: 24 }, (_, h) => (h > 12 && h < 18 ? 40 : 5)),
        weather_code: Array.from({ length: 24 }, (_, h) => (h > 12 && h < 18 ? 61 : 2)) } });
  }
  if (url.includes("open-meteo")) throw new Error("нет сети в тесте");
  if (url.startsWith("https://nominatim.openstreetmap.org/reverse")) {
    assert.match(init.headers["User-Agent"], /svet-bot/);
    const lat = Number(new URL(url).searchParams.get("lat"));
    W.geoCalls = (W.geoCalls || 0) + 1;
    const a: Record<number, any> = {
      46.1: { village: "Лиманка", road: "вулиця Перлинна", house_number: "1а" },
      46.2: { village: "Лиманка", road: "Перлинна вулиця" },
      46.3: { city: "Одеса", road: "вулиця Невідома", house_number: "3" },
    };
    return json({ address: a[lat] || {} });
  }
  throw new Error("неожиданный запрос " + url);
}) as any;

const main = async () => {
  const { setNow, localToMs } = await import("../lib/time");
  const { MemoryStore, PgStore } = await import("../lib/store");
  const bot = await import("../lib/bot");
  const store = process.env.TEST_PG_URL ? new PgStore(process.env.TEST_PG_URL) : new MemoryStore();
  console.log("хранилище:", store.kind);
  // браузерный путь проверяется отдельно; здесь — запрет на браузер, чтобы падение HTTP было видно
  process.env.CHROME_PATH = "/nonexistent";

  const D = "2026-12-09", D2 = "2026-12-10";
  const ts = (d: string) => localToMs(d) / 1000;
  const hours = (off: number[] = [], extra: Record<string, string> = {}) => {
    const g: Record<string, string> = {};
    for (let h = 1; h <= 24; h++) g[h] = off.includes(h) ? "no" : "yes";
    return { ...g, ...extra };
  };
  const setFact = (g51: any, g51tom?: any, update = "09.12.2026 10:10") => {
    const data: any = { [ts(D)]: { "GPV5.1": g51, "GPV3.2": hours([9, 10]), "GPV2.2": hours() } };
    if (g51tom) data[ts(D2)] = { "GPV5.1": g51tom, "GPV3.2": hours(), "GPV2.2": hours() };
    W.fact = { data, update, today: ts(D) };
  };
  let uidN = 0;
  const msg = (uid: number, text: string, name = "Аня") =>
    ({ update_id: ++uidN, message: { message_id: 100000 + uidN, chat: { id: uid, type: "private", first_name: name }, text } });
  const at = (d: string, h: number, m = 0) => setNow(localToMs(d, h, m));
  const say = async (uid: number, text: string, name?: string) => { SENT.length = 0; await bot.handleWebhook(msg(uid, text, name), store); return [...SENT]; };
  const tick = async (opts: any = {}) => { SENT.length = 0; await bot.tick({ store, ...opts }); return [...SENT]; };
  const to = (m: typeof SENT, uid: number) => m.filter((x) => x.uid === String(uid)).map((x) => x.text);
  const show = (label: string, m: typeof SENT) => { console.log(`\n===== ${label} → ${m.length}`); for (const x of m) console.log(`--- → ${x.uid}${x.silent ? " (без звука)" : ""}\n${x.text}`); };

  // 10:30–14:30 и 21:00–24:00
  setFact(hours([12, 13, 14, 22, 23, 24], { "11": "second", "15": "first" }));
  at(D, 12, 45);
  await tick({ force: true }); // первый запуск: пользователей нет, но график загружается

  // 1. Владелец (111) — первый пользователь
  let m = await say(111, "/start", "Влад");
  assert.ok(to(m, 111)[0].includes("Привет! Это «Есть свет? 💡»") && to(m, 111)[0].includes("Геолокация"), to(m, 111)[0]);
  m = await say(111, "Лиманка Перлинна 1а");
  show("владелец: адрес", m);
  // очередь 5.1 новая: «ищу…» → «беру график…» → итог с картинкой; промежуточные сообщения и сам адрес убраны
  assert.ok(to(m, 111).some((t) => t.includes("Лиманка, Перлинна 1/А → очередь <b>5.1</b>") && t.includes("беру её график")), to(m, 111).join("\n"));
  const fin = m.filter((x) => x.uid === "111").pop()!;
  assert.ok(fin.photos === 1 && fin.text.includes("Сейчас света нет</b> · до 14:30") && fin.text.includes("<blockquote>🔴 <b>10:30–14:30</b>"), fin.text);
  assert.ok(JSON.stringify(fin.markup).includes("💡 Сегодня"), "у итогового сообщения — клавиатура");
  const temps = m.filter((x) => x.uid === "111" && x !== fin).map((x) => x.id!);
  assert.deepEqual(DELETED.filter((x) => temps.includes(x)).sort(), temps.sort(), "«ищу…» и «беру график…» должны быть удалены");
  assert.ok(DELETED.includes(100000 + uidN), "сообщение с адресом убрано");
  show("итог подписки", [fin]);

  // 2. Аня: пять /start → один ответ (в одной пачке — каждый вебхук отдельно, поэтому проверяем «привет» + владельцу уведомление)
  m = await say(222, "/start", "Аня");
  assert.ok(to(m, 111).some((t) => t.includes("К боту подключился(ась): <b>Аня</b>")));
  m = await say(222, "/today");
  assert.ok(to(m, 222)[0].includes("У тебя пока нет адресов"));
  W.calls.length = 0;
  m = await say(222, "Лиманка, Перлинна, 1а");
  assert.ok(to(m, 222).some((t) => t.includes("Готово")));
  assert.deepEqual(W.calls, [], "второй адрес на той же улице должен браться из кэша в базе: " + W.calls.join(","));

  // 3. Разные адреса
  m = await say(333, "Дерибасовская 5", "Петя");
  assert.ok(to(m, 333).some((t) => t.includes("Дерибасівська 5 → очередь <b>3.2</b>")), to(m, 333).join("\n"));
  m = await say(444, "5.1", "Оля");
  assert.ok(to(m, 444)[0].includes("Подписал на очередь 5.1"));
  m = await say(555, "5"); assert.ok(to(m, 555)[0].includes("Уточни подгруппу") && JSON.stringify(m[m.length - 1].markup).includes("q:5.2"));
  m = await say(666, "Перлинна, 1"); assert.ok(to(m, 666).some((t) => t.includes("есть в нескольких местах")));
  m = await say(777, "Одеса, Дерибасівська, 99"); assert.ok(to(m, 777).some((t) => t.includes("Нет дома «99»") && t.includes("5, 7")));
  m = await say(888, "привет"); assert.ok(to(m, 888)[0].includes("Не понял"));
  m = await say(999, "Лиманка, Жемчужная, 1а"); assert.ok(to(m, 999).some((t) => t.includes("Не нашёл улицу «Жемчужная»") && t.includes("Перлинна")));

  // 4. Изменение графика 5.1 → 111, 222, 444
  setFact(hours([12, 13, 14, 20, 22, 23, 24], { "11": "second", "15": "first" }), undefined, "09.12.2026 13:00");
  at(D, 13, 0);
  m = await tick();
  show("изменение 5.1", m);
  const changed = new Set(m.filter((x) => x.text.includes("ДТЭК изменил график")).map((x) => x.uid));
  assert.deepEqual([...changed].sort(), ["111", "222", "444"]);
  assert.ok(to(m, 444)[0].includes("🔌 Очередь <b>5.1</b>") && to(m, 444)[0].includes("было: 10:30–14:30, 21:00–24:00"));

  // 5. Повторный tick — тишина; блокировка — второй параллельный не идёт
  at(D, 13, 5); m = await tick({ force: true }); assert.equal(m.length, 0, JSON.stringify(m));
  await store.lock("tick", 10); assert.equal((await bot.tick({ store })).skipped !== undefined, true); await store.unlock("tick");

  // 6. Свет включили 14:30 (tick пришёл в 14:41 из-за разброса Vercel)
  at(D, 14, 41); m = await tick();
  show("свет включили", m);
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("Свет включили")).map((x) => x.uid))].sort(), ["111", "222", "444"]);
  assert.ok(to(m, 111).some((t) => t.includes("Свет включили</b> · 14:30") && t.includes("Следующее: <b>сегодня 19:00–20:00</b>")));

  // 7. Напоминание с запасом: отключение 19:00, tick в 17:40 → «через 1 ч 20 мин»; второй раз не шлёт
  at(D, 17, 40); m = await tick();
  show("напоминание заранее", m);
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("отключение</b>")).map((x) => x.uid))].sort(), ["111", "222", "444"]);
  assert.ok(to(m, 111)[0].includes("Через 1 ч 20 мин"));
  at(D, 17, 55); m = await tick(); assert.equal(m.filter((x) => x.text.includes("отключение</b>")).length, 0);

  // 8. Аварийка по адресу 1/А → только 111 и 222
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type: "Екстренні відключення", start_date: "18:10 09.12.2026", end_date: "", sub_type_reason: ["GPV5.1"] };
  at(D, 18, 10); m = await tick();
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("Екстренні")).map((x) => x.uid))].sort(), ["111", "222"]);
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type_reason: ["GPV5.1"] };
  at(D, 18, 20); m = await tick(); assert.ok(m.some((x) => x.text.includes("больше не показывает")));

  // 9. Сайт ДТЭК лежит: улица из кэша — сразу готово; новая улица — запомнить и обработать позже
  W.fail = true;
  W.calls.length = 0;
  at(D, 18, 30); m = await say(1010, "Лиманка, Перлинна, 1Б", "Макс");
  assert.ok(to(m, 1010).some((t) => t.includes("Перлинна 1/Б → очередь <b>5.1</b>")), to(m, 1010).join("\n"));
  HOUSES["с. Фонтанка|вул. Степова"] = { "3": { sub_type_reason: ["GPV5.1"] } };
  m = await say(1011, "Фонтанка, Степова, 3", "Ира");
  assert.ok(to(m, 1011).some((t) => t.includes("Адрес запомнил")), to(m, 1011).join("\n"));
  W.fail = false;
  at(D, 18, 40); m = await tick();
  assert.ok(to(m, 1011).some((t) => t.includes("Степова 3 → очередь <b>5.1</b>")), JSON.stringify(m));

  // 10. /my, /del1, /stop
  m = await say(222, "/my"); assert.ok(to(m, 222)[0].includes("1. Лиманка, Перлинна 1/А — очередь <b>5.1</b>"));
  m = await say(333, "/del1"); assert.ok(to(m, 333)[0].includes("Удалил: Дерибасівська 5"));
  m = await say(888, "/stop"); assert.ok(to(m, 888)[0].includes("Отписал"));
  assert.equal(await store.hget("users", "888"), null);

  // 11. Утро: сводка с запасом (tick в 07:41) всем с подписками, один раз
  setFact(hours([12, 13, 14, 20, 22, 23, 24]), hours([9, 10]));
  at(D2, 7, 41); m = await tick({ force: true });
  show("утро", m.filter((x) => x.text.includes("Доброе утро")).slice(0, 1));
  const mor = new Set(m.filter((x) => x.text.includes("Доброе утро")).map((x) => x.uid));
  assert.deepEqual([...mor].sort(), ["1010", "1011", "111", "222", "444"]);
  at(D2, 8, 0); m = await tick(); assert.equal(m.filter((x) => x.text.includes("Доброе утро")).length, 0);

  // 12. Ночное «свет включили» без звука (отключение 21:00–24:00)
  const night = await store.hgetall("sent");
  await store.hdel("sent", ...Object.keys(night).filter((k) => k.includes("|on|")));
  at(D2, 0, 5);
  m = await tick();
  // (вчерашнее 21–24 закончилось в 00:00 — до 60 мин после конца ещё сообщаем)
  const on = m.filter((x) => x.text.includes("Свет включили") && x.text.includes("21:00–24:00"));
  assert.ok(on.length && on.every((x) => x.silent), JSON.stringify(m.map((x) => [x.uid, x.silent, x.text.slice(0, 40)])));

  // 13. Вебхук сам запускает проверку, если расписание Vercel давно не срабатывало
  await store.hset("meta", { last_tick: String(localToMs(D2, 0, 0)) });
  at(D2, 2, 0);
  const before = Number(await store.hget("meta", "last_tick"));
  await say(222, "/status");
  assert.ok(Number(await store.hget("meta", "last_tick")) > before);

  // 14. checkSecret
  assert.ok(bot.checkSecret(new Request("https://x/api/tick?key=s3cret")));
  assert.ok(bot.checkSecret(new Request("https://x/api/tick", { headers: { authorization: "Bearer s3cret" } })));
  assert.ok(!bot.checkSecret(new Request("https://x/api/tick?key=nope")));
  assert.match(bot.webhookSecret(), /^[0-9a-f]{48}$/);


  // 15. Кнопки: главная клавиатура после подписки, шкала, переключение дня, удаление, настройки
  const cb = async (uid: number, data: string, photo = false) => {
    SENT.length = 0; EDITS.length = 0; ANSWERS.length = 0;
    await bot.handleWebhook({ update_id: ++uidN, callback_query: { id: "cq" + uidN, from: { id: uid }, data,
      message: { message_id: 77, chat: { id: uid, type: "private" }, ...(photo ? { photo: [{ file_id: "x" }] } : {}) } } }, store);
    return { sent: [...SENT], edits: [...EDITS], answers: [...ANSWERS] };
  };
  at(D2, 9, 0);
  m = await say(2020, "Лиманка, Перлинна, 1а", "Тест");
  const ok = m.find((x) => x.text.includes("Готово"))!;
  assert.ok(ok.markup?.keyboard?.flat().some((b: any) => b.text === "💡 Сегодня"), "нет главной клавиатуры");
  assert.ok(ok.photos === 1 && ok.text.includes("<blockquote>") && !ok.text.includes("<code>00</code>"), ok.text);
  m = await say(2020, "💡 Сегодня");
  assert.ok(m[0].photos === 1 && m[0].text.includes("📅 <b>Сегодня</b>") && m[0].text.includes("<blockquote>") && JSON.stringify(m[0].markup).includes("day:1"), m[0].text);
  // повторное «Сегодня»: прошлый ответ и нажатие кнопки удаляются
  const prevId = m[0].id!;
  DELETED.length = 0;
  m = await say(2020, "💡 Сегодня");
  assert.ok(DELETED.includes(prevId) && DELETED.includes(100000 + uidN), "старый ответ и нажатие должны удалиться: " + DELETED);
  assert.ok(!DELETED.includes(ok.id!), "сообщение с клавиатурой не трогаем");
  let r = await cb(2020, "day:1");
  assert.ok(r.edits[0]?.text.includes("Завтра") && JSON.stringify(r.edits[0].markup).includes("• Завтра •"), JSON.stringify(r));
  m = await say(2020, "🏠 Мои адреса");
  assert.ok(JSON.stringify(m[0].markup).includes("del:"), JSON.stringify(m[0].markup));
  r = await cb(2020, "pick");
  assert.ok(JSON.stringify(r.sent[0].markup).includes("q:6.2"));
  r = await cb(2020, "q:3.2");
  assert.ok(r.sent.some((x) => x.text.includes("Подписал на очередь 3.2")));
  const delKey = JSON.parse(await store.hget("users", "2020")).subs[1].group;
  r = await cb(2020, `del:${delKey}`);
  assert.ok(r.answers[0].includes("Удалил") && !r.edits[0].text.includes("очередь 3.2"), JSON.stringify(r));
  // настройки: предупреждать за 90 мин, сводку выключить
  m = await say(2020, "⚙️ Настройки");
  assert.ok(m[0].text.includes("Настройки") && JSON.stringify(m[0].markup).includes("set:lead"));
  r = await cb(2020, "set:lead"); r = await cb(2020, "set:morning");
  const st2020 = JSON.parse(await store.hget("users", "2020"));
  assert.equal(st2020.settings.lead, 90); assert.equal(st2020.settings.morning, false);
  assert.ok(r.edits[0].text.includes("Предупреждаю за <b>1,5 ч</b>") && JSON.stringify(r.edits[0].markup).includes("▫️ Утренняя"));
  // статус показывает «через сколько»
  m = await say(2020, "📊 Сейчас");
  assert.ok(m[0].text.includes("Что сейчас") && (m[0].text.includes("через") || m[0].text.includes("ещё")), m[0].text);
  show("статус", m);
  r = await cb(9999, "day:0"); assert.equal(r.answers[0], "Нажми /start");

  // 16. Ответы берут график только из базы — сайт ДТЭК не трогают
  W.pages = 0; W.calls.length = 0;
  for (const b of ["💡 Сегодня", "📅 Завтра", "📊 Сейчас", "🏠 Мои адреса"]) await say(2020, b);
  m = await say(4040, "5.1", "Ира");
  assert.ok(to(m, 4040).length === 1 && to(m, 4040)[0].includes("Подписал на очередь 5.1") && to(m, 4040)[0].includes("📅"), to(m, 4040).join("\n"));
  assert.equal(W.pages + W.calls.length, 0, "ответы не должны ходить на сайт ДТЭК");
  assert.ok(!("fact" in (await store.hgetall("meta"))), "весь график ДТЭК в базе не храним");
  const tracked = Object.keys(await store.hgetall("gsched")).sort();
  assert.ok(!tracked.includes("2.2") && !tracked.includes("GPV2.2"), "очередь без подписчиков в базе не нужна: " + tracked);

  // 17. Новая очередь: ответ сразу, график — следом (один раз с сайта ДТЭК), дальше — из базы
  m = await say(4041, "2.2", "Гена");
  show("новая очередь", m);
  assert.ok(to(m, 4041)[0].includes("Подписал на очередь 2.2") && to(m, 4041)[0].includes("беру её график"), to(m, 4041).join("\n"));
  const f2 = m.filter((x) => x.uid === "4041")[1];
  assert.ok(f2.photos === 1 && f2.text.includes("Подписал на очередь 2.2") && f2.text.includes("Отключений нет"), f2.text);
  assert.equal(W.pages, 1);
  m = await say(4042, "2.2", "Лена");
  assert.ok(to(m, 4042).length === 1 && to(m, 4042)[0].includes("📅"), to(m, 4042).join("\n"));
  assert.equal(W.pages, 1, "вторая подписка на ту же очередь — из базы");

  // 18. Новая очередь, когда сайт лежит → график придёт после проверки
  W.fail = true;
  m = await say(4043, "1.1", "Оксана");
  assert.ok(to(m, 4043).some((t) => t.includes("не отвечает") && t.includes("после ближайшей проверки")), to(m, 4043).join("\n"));
  W.fail = false;
  at(D2, 9, 20); m = await tick();
  assert.ok(to(m, 4043).some((t) => t.includes("График очереди 1.1")), JSON.stringify(to(m, 4043)));
  assert.ok(!to(m, 4041).some((t) => t.includes("График очереди")), "старым подписчикам повторно не шлём");

  // 19. Погода: проверка кладёт прогноз в базу, ответ берёт его оттуда
  W.wx = true; W.wxCalls = 0;
  at(D2, 9, 40); await tick();
  const fetched = W.wxCalls;
  assert.ok(fetched >= 1, "проверка должна обновить прогноз");
  m = await say(2020, "🌤 Погода");
  assert.ok(m[0].photos === 1 && m[0].text.includes("Погода") && m[0].text.includes("от −3° до +4°"), JSON.stringify(m[0]));
  await (await import("fs/promises")).writeFile("/tmp/test-wx.png", Buffer.from(await m[0].png!.arrayBuffer()));
  // утро: альбом «график + погода», текст — подписью под альбомом (одно сообщение)
  m = await say(2020, "/morning");
  assert.ok(m.length === 1 && m[0].photos === 2 && m[0].text.includes("Доброе утро") && m[0].text.includes("Погода"),
    JSON.stringify(m.map((x) => [x.photos, x.text.slice(0, 30)])));
  assert.equal(W.wxCalls, fetched, "ответ «Погода» — из базы");
  at(D2, 9, 55); await tick();
  assert.equal(W.wxCalls, fetched, "прогноз моложе часа не перекачиваем");
  // 20. Картинки: «Сегодня» — фото + тот же текст подписью, кнопки дней меняют подпись
  m = await say(111, "💡 Сегодня");
  assert.equal(m.length, 1, JSON.stringify(m.map((x) => x.text)));
  assert.ok(m[0].photos === 1 && m[0].text.includes("📅 <b>Сегодня") && JSON.stringify(m[0].markup).includes("day:1"), JSON.stringify(m[0]));
  const png = Buffer.from(await m[0].png!.arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const { writeFile } = await import("fs/promises");
  await writeFile("/tmp/test-card.png", png);
  r = await cb(111, "day:1", true);
  assert.ok(r.edits[0]?.text.startsWith("[подпись]") && r.edits[0].text.includes("Завтра"), JSON.stringify(r.edits));
  // две очереди → две картинки альбомом, следом текст с кнопками
  m = await say(111, "2.2");
  m = await say(111, "📅 Завтра");
  assert.ok(m[0].photos === 2 && m[1].text.includes("Завтра") && JSON.stringify(m[1].markup).includes("day:0"), JSON.stringify(m.map((x) => [x.photos, x.text.slice(0, 40)])));
  // утро — тоже с картинками
  m = await say(111, "/morning");
  assert.ok(m.some((x) => x.photos) && m.some((x) => x.text.includes("Доброе утро")), JSON.stringify(m.map((x) => [x.photos, x.text.slice(0, 40)])));
  // 21. Геолокация при старте: кнопка в клавиатуре → «это твой дом?» → подписка
  const sayLoc = async (uid: number, lat: number, lon = 30.7) => {
    SENT.length = 0;
    await bot.handleWebhook({ update_id: ++uidN, message: { message_id: 100000 + uidN, chat: { id: uid, type: "private", first_name: "Гео" },
      location: { latitude: lat, longitude: lon } } }, store);
    return [...SENT];
  };
  m = await say(6060, "/start", "Гео");
  const kb0 = JSON.stringify(m.find((x) => x.uid === "6060")!.markup);
  assert.ok(kb0.includes('"request_location":true') && kb0.includes("🔢 Выбрать очередь"), kb0);
  m = await sayLoc(6060, 46.1);
  show("геолокация", m);
  const conf = m.find((x) => x.text.includes("Похоже, это твой дом"))!;
  assert.ok(conf && conf.text.includes("Лиманка, Перлинна 1/А") && conf.text.includes("очередь <b>5.1</b>") && JSON.stringify(conf.markup).includes("geo:ok"), JSON.stringify(m));
  r = await cb(6060, "geo:ok");
  assert.ok(r.sent.some((x) => x.text.includes("Готово") && JSON.stringify(x.markup ?? {}).includes("💡 Сегодня")), JSON.stringify(r.sent.map((x) => x.text)));
  assert.equal(JSON.parse(await store.hget("users", "6060")).subs.length, 1);

  // 22. По точке нашлась только улица → спросить номер дома
  await say(6061, "/start", "Гео2");
  m = await sayLoc(6061, 46.2);
  assert.ok(m.some((x) => x.text.includes("Ты на улице") && x.text.includes("Напиши номер дома")), JSON.stringify(m.map((x) => x.text)));
  m = await say(6061, "1б");
  assert.ok(m.some((x) => x.text.includes("Перлинна 1/Б")), JSON.stringify(m.map((x) => x.text)));
  // 23. Точка, где дома нет в базе
  m = await sayLoc(6061, 46.3);
  assert.ok(m.some((x) => x.text.includes("не нашёл дом")), JSON.stringify(m.map((x) => x.text)));

  // 24. Сменить адрес на очередь: «Мои адреса» → ✏️ → «3.2» → старый адрес убран, внизу снова меню
  m = await say(6060, "🏠 Мои адреса");
  const chg = JSON.parse(JSON.stringify(m[0].markup)).inline_keyboard[0][0].callback_data;
  assert.ok(chg.startsWith("chg:"), chg);
  r = await cb(6060, chg);
  assert.ok(r.sent[0].text.includes("Меняем") && JSON.stringify(r.sent[0].markup).includes("↩️ Отмена"), JSON.stringify(r.sent));
  m = await say(6060, "3.2");
  assert.ok(m.some((x) => x.text.includes("Подписал на очередь 3.2") && JSON.stringify(x.markup ?? {}).includes("💡 Сегодня")), JSON.stringify(m.map((x) => x.text)));
  assert.deepEqual(JSON.parse(await store.hget("users", "6060")).subs.map((x: any) => x.group || x.addr), ["GPV3.2"]);
  // 25. Отмена смены
  r = await cb(6060, "chg:GPV3.2");
  m = await say(6060, "↩️ Отмена");
  assert.ok(m[0].text.includes("ничего не меняю") && JSON.stringify(m[0].markup).includes("💡 Сегодня"), JSON.stringify(m));
  assert.deepEqual(JSON.parse(await store.hget("users", "6060")).subs.map((x: any) => x.group), ["GPV3.2"]);
  // 26. Добавить по геолокации
  r = await cb(6060, "add");
  assert.ok(JSON.stringify(r.sent[0].markup).includes('"request_location":true'));
  await sayLoc(6060, 46.1);
  r = await cb(6060, "geo:ok");
  assert.equal(JSON.parse(await store.hget("users", "6060")).subs.length, 2);

  // напоминания — по-прежнему текстом (без картинок)
  console.log("\nNEXT-ВЕРСИЯ: ВСЁ ОК");
};
main().catch((e) => { console.error(e); process.exit(1); });
