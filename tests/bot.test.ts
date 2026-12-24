// npx tsx tests/bot.test.ts — сценарии на моках (Redis в памяти, подменённые Telegram/ДТЭК/погода)
process.env.DTEK_BASE = "https://dtek.test";
process.env.TELEGRAM_BOT_TOKEN = "fake";
process.env.CRON_SECRET = "s3cret";
process.env.CPU_USAGE_OFF = "1"; // процессор самого теста не считаем — расход подставляем вручную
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
  assert.ok(to(m, 111)[0].includes("Привіт! Це «Є світло? 💡»") && to(m, 111)[0].includes("Геолокація"), to(m, 111)[0]);
  m = await say(111, "Лиманка Перлинна 1а");
  show("владелец: адрес", m);
  // очередь 5.1 новая: «ищу…» → «беру график…» → итог с картинкой; промежуточные сообщения и сам адрес убраны
  assert.ok(to(m, 111).some((t) => t.includes("Лиманка, Перлинна 1/А → черга <b>5.1</b>") && t.includes("беру її графік")), to(m, 111).join("\n"));
  const fin = m.filter((x) => x.uid === "111").pop()!;
  assert.ok(fin.photos === 1 && fin.text.includes("Зараз світла немає</b> · до 14:30") && fin.text.includes("<blockquote>🔴 <b>10:30–14:30</b>"), fin.text);
  assert.ok(JSON.stringify(fin.markup).includes("💡 Сьогодні"), "у итогового сообщения — клавиатура");
  const temps = m.filter((x) => x.uid === "111" && x !== fin).map((x) => x.id!);
  assert.deepEqual(DELETED.filter((x) => temps.includes(x)).sort(), temps.sort(), "«ищу…» и «беру график…» должны быть удалены");
  assert.ok(DELETED.includes(100000 + uidN), "сообщение с адресом убрано");
  show("итог подписки", [fin]);

  // 2. Аня: пять /start → один ответ (в одной пачке — каждый вебхук отдельно, поэтому проверяем «привет» + владельцу уведомление)
  m = await say(222, "/start", "Аня");
  assert.ok(to(m, 111).some((t) => t.includes("До бота приєднався(лась): <b>Аня</b>")));
  m = await say(222, "/today");
  assert.ok(to(m, 222)[0].includes("У тебе поки немає адрес"));
  W.calls.length = 0;
  m = await say(222, "Лиманка, Перлинна, 1а");
  assert.ok(to(m, 222).some((t) => t.includes("Готово")));
  assert.deepEqual(W.calls, [], "второй адрес на той же улице должен браться из кэша в базе: " + W.calls.join(","));

  // 3. Разные адреса
  m = await say(333, "Дерибасовская 5", "Петя");
  assert.ok(to(m, 333).some((t) => t.includes("Дерибасівська 5 → черга <b>3.2</b>")), to(m, 333).join("\n"));
  m = await say(444, "5.1", "Оля");
  assert.ok(to(m, 444)[0].includes("Підписав на чергу 5.1"));
  m = await say(555, "5"); assert.ok(to(m, 555)[0].includes("Уточни підчергу") && JSON.stringify(m[m.length - 1].markup).includes("q:5.2"));
  m = await say(666, "Перлинна, 1"); assert.ok(to(m, 666).some((t) => t.includes("є в кількох місцях")));
  m = await say(777, "Одеса, Дерибасівська, 99"); assert.ok(to(m, 777).some((t) => t.includes("Немає будинку «99»") && t.includes("5, 7")));
  m = await say(888, "привет"); assert.ok(to(m, 888)[0].includes("Не зрозумів"));
  m = await say(999, "Лиманка, Жемчужная, 1а"); assert.ok(to(m, 999).some((t) => t.includes("Не знайшов вулицю «Жемчужная»") && t.includes("Перлинна")));

  // 4. Изменение графика 5.1 → 111, 222, 444
  setFact(hours([12, 13, 14, 20, 22, 23, 24], { "11": "second", "15": "first" }), undefined, "09.12.2026 13:00");
  at(D, 13, 0);
  m = await tick();
  show("изменение 5.1", m);
  const changed = new Set(m.filter((x) => x.text.includes("ДТЕК змінив графік")).map((x) => x.uid));
  assert.deepEqual([...changed].sort(), ["111", "222", "444"]);
  const ch444 = m.find((x) => x.uid === "444")!;
  assert.ok(ch444.text.includes("🔌 Черга <b>5.1</b>") && ch444.text.includes("🆕 Нове відключення <b>19:00–20:00</b>") &&
    ch444.text.includes("було 7 год → стало <b>8 год</b>") && ch444.photos === 1, ch444.text);
  { // что поменялось — словами
    const { diffDay } = await import("../lib/schedule");
    const mk = (off: [number, number][]) => { const a = Array(48).fill("1"); for (const [x, y] of off) for (let i = x * 2; i < y * 2; i++) a[i] = "0"; return a.join(""); };
    assert.deepEqual(diffDay(mk([[6.5, 8.5], [10, 12], [15, 19]]), mk([[6.5, 8.5], [10, 12], [16, 19]])), ["✏️ 15:00–19:00 → <b>16:00–19:00</b>"]);
    assert.deepEqual(diffDay(mk([[10, 12], [15, 19]]), mk([[15, 19]])), ["✅ Скасували відключення 10:00–12:00"]);
    assert.deepEqual(diffDay(mk([[15, 19]]), mk([[8, 10], [15, 19]])), ["🆕 Нове відключення <b>08:00–10:00</b>"]);
  }

  // 5. Повторный tick — тишина; блокировка — второй параллельный не идёт
  at(D, 13, 5); m = await tick({ force: true }); assert.equal(m.length, 0, JSON.stringify(m));
  await store.lock("tick", 10); assert.equal((await bot.tick({ store })).skipped !== undefined, true); await store.unlock("tick");

  // 6. Світло увімкнули 14:30. Плановой проверки ещё не было, но 444 нажал кнопку в 14:32 —
  // уведомление уходит всем сразу; проверка в 14:41 его не повторяет
  at(D, 14, 32); m = await say(444, "📊 Зараз");
  show("свет включили", m);
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("Світло увімкнули")).map((x) => x.uid))].sort(), ["111", "222", "444"]);
  assert.ok(to(m, 111).some((t) => t.includes("Світло увімкнули</b> · 14:30") && t.includes("Наступне: <b>сьогодні 19:00–20:00</b>")));
  at(D, 14, 41); m = await tick();
  assert.equal(m.filter((x) => x.text.includes("Світло увімкнули")).length, 0, "второй раз не шлём");

  // 7. Напоминание с запасом: отключение 19:00, tick в 17:40 → «через 1 ч 20 мин»; второй раз не шлёт
  at(D, 17, 40); m = await tick();
  show("напоминание заранее", m);
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("відключення</b>")).map((x) => x.uid))].sort(), ["111", "222", "444"]);
  assert.ok(to(m, 111)[0].includes("Через 1 год 20 хв"));
  at(D, 17, 55); m = await tick(); assert.equal(m.filter((x) => x.text.includes("відключення</b>")).length, 0);

  // 8. Аварийка по адресу 1/А → только 111 и 222
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type: "Екстренні відключення", start_date: "18:10 09.12.2026", end_date: "", sub_type_reason: ["GPV5.1"] };
  at(D, 18, 10); m = await tick();
  assert.deepEqual([...new Set(m.filter((x) => x.text.includes("Екстренні")).map((x) => x.uid))].sort(), ["111", "222"]);
  const em = m.find((x) => x.uid === "111" && x.text.includes("Аварійне відключення"))!;
  assert.ok(em && em.text.includes("Початок: <b>09.12 о 18:10</b>") && em.text.includes("Причина: Екстренні") &&
    em.text.includes("Черга: <b>5.1</b>"), em?.text);
  show("аварийка", [em]);
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type_reason: ["GPV5.1"] };
  at(D, 18, 20); m = await tick();
  const cancel = m.find((x) => x.uid === "111" && x.text.includes("Аварійне відключення скасовано"))!;
  assert.ok(cancel && cancel.text.includes("більше не показує") && cancel.text.includes("тривало 10 хв"), JSON.stringify(m.map((x) => x.text)));
  assert.ok(DELETED.includes(em.id!), "сообщение об аварии заменяется отменой");

  // 9. Сайт ДТЭК лежит: улица из кэша — сразу готово; новая улица — запомнить и обработать позже
  W.fail = true;
  W.calls.length = 0;
  at(D, 18, 30); m = await say(1010, "Лиманка, Перлинна, 1Б", "Макс");
  assert.ok(to(m, 1010).some((t) => t.includes("Перлинна 1/Б → черга <b>5.1</b>")), to(m, 1010).join("\n"));
  HOUSES["с. Фонтанка|вул. Степова"] = { "3": { sub_type_reason: ["GPV5.1"] } };
  m = await say(1011, "Фонтанка, Степова, 3", "Ира");
  assert.ok(to(m, 1011).some((t) => t.includes("Адресу запамʼятав")), to(m, 1011).join("\n"));
  W.fail = false;
  at(D, 18, 40); m = await tick();
  assert.ok(to(m, 1011).some((t) => t.includes("Степова 3 → черга <b>5.1</b>")), JSON.stringify(m));

  // 10. /my, /del1, /stop
  m = await say(222, "/my"); assert.ok(to(m, 222)[0].includes("1. Лиманка, Перлинна 1/А — черга <b>5.1</b>"));
  m = await say(333, "/del1"); assert.ok(to(m, 333)[0].includes("Видалив: Дерибасівська 5"));
  m = await say(888, "/stop"); assert.ok(to(m, 888)[0].includes("Відписав"));
  assert.equal(await store.hget("users", "888"), null);

  // 11. Утро: сводка с запасом (tick в 07:41) всем с подписками, один раз
  setFact(hours([12, 13, 14, 20, 22, 23, 24]), hours([9, 10]));
  at(D2, 7, 41); m = await tick({ force: true });
  show("утро", m.filter((x) => x.text.includes("Доброго ранку")).slice(0, 1));
  const mor = new Set(m.filter((x) => x.text.includes("Доброго ранку")).map((x) => x.uid));
  assert.deepEqual([...mor].sort(), ["1010", "1011", "111", "222", "444"]);
  at(D2, 8, 0); m = await tick(); assert.equal(m.filter((x) => x.text.includes("Доброго ранку")).length, 0);

  // 12. Ночное «свет включили» без звука (отключение 21:00–24:00)
  const night = await store.hgetall("sent");
  await store.hdel("sent", ...Object.keys(night).filter((k) => k.includes("|on|")));
  at(D2, 0, 5);
  m = await tick();
  // (вчерашнее 21–24 закончилось в 00:00 — до 60 мин после конца ещё сообщаем)
  const on = m.filter((x) => x.text.includes("Світло увімкнули") && x.text.includes("21:00–24:00"));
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
  assert.ok(ok.markup?.keyboard?.flat().some((b: any) => b.text === "💡 Сьогодні"), "нет главной клавиатуры");
  assert.ok(ok.photos === 1 && ok.text.includes("<blockquote>") && !ok.text.includes("<code>00</code>"), ok.text);
  m = await say(2020, "💡 Сьогодні");
  assert.ok(m[0].photos === 1 && m[0].text.includes("📅 <b>Сьогодні</b>") && m[0].text.includes("<blockquote>") && JSON.stringify(m[0].markup).includes("day:1"), m[0].text);
  // повторное «Сегодня»: прошлый ответ и нажатие кнопки удаляются
  const prevId = m[0].id!;
  DELETED.length = 0;
  m = await say(2020, "💡 Сьогодні");
  assert.ok(DELETED.includes(prevId) && DELETED.includes(100000 + uidN), "старый ответ и нажатие должны удалиться: " + DELETED);
  assert.ok(!DELETED.includes(ok.id!), "сообщение с клавиатурой не трогаем");
  let r = await cb(2020, "day:1");
  assert.ok(r.edits[0]?.text.includes("Завтра") && JSON.stringify(r.edits[0].markup).includes("• Завтра •"), JSON.stringify(r));
  m = await say(2020, "🏠 Мои адреса");
  assert.ok(JSON.stringify(m[0].markup).includes("del:"), JSON.stringify(m[0].markup));
  r = await cb(2020, "pick");
  assert.ok(JSON.stringify(r.sent[0].markup).includes("q:6.2"));
  r = await cb(2020, "q:3.2");
  assert.ok(r.sent.some((x) => x.text.includes("Підписав на чергу 3.2")));
  const delKey = JSON.parse(await store.hget("users", "2020")).subs[1].group;
  r = await cb(2020, `del:${delKey}`);
  assert.ok(r.answers[0].includes("Видалив") && !r.edits[0].text.includes("очередь 3.2"), JSON.stringify(r));
  // настройки: предупреждать за 90 мин, сводку выключить
  m = await say(2020, "⚙️ Настройки");
  assert.ok(m[0].text.includes("Налаштування") && JSON.stringify(m[0].markup).includes("set:lead"));
  r = await cb(2020, "set:lead"); r = await cb(2020, "set:morning");
  const st2020 = JSON.parse(await store.hget("users", "2020"));
  assert.equal(st2020.settings.lead, 90); assert.equal(st2020.settings.morning, false);
  assert.ok(r.edits[0].text.includes("Попереджаю за <b>1,5 год</b>") && JSON.stringify(r.edits[0].markup).includes("▫️ Ранкове"));
  // статус показывает «через сколько»
  m = await say(2020, "📊 Сейчас");
  assert.ok(m[0].text.includes("Що зараз") && (m[0].text.includes("через") || m[0].text.includes("ще")), m[0].text);
  show("статус", m);
  r = await cb(9999, "day:0"); assert.equal(r.answers[0], "Натисни /start");

  // 16. Ответы берут график только из базы — сайт ДТЭК не трогают
  W.pages = 0; W.calls.length = 0;
  for (const b of ["💡 Сьогодні", "📅 Завтра", "📊 Сейчас", "🏠 Мои адреса"]) await say(2020, b);
  m = await say(4040, "5.1", "Ира");
  assert.ok(to(m, 4040).length === 1 && to(m, 4040)[0].includes("Підписав на чергу 5.1") && to(m, 4040)[0].includes("📅"), to(m, 4040).join("\n"));
  assert.equal(W.pages + W.calls.length, 0, "ответы не должны ходить на сайт ДТЭК");
  assert.ok(!("fact" in (await store.hgetall("meta"))), "весь график ДТЭК в базе не храним");
  const tracked = Object.keys(await store.hgetall("gsched")).sort();
  assert.ok(!tracked.includes("2.2") && !tracked.includes("GPV2.2"), "очередь без подписчиков в базе не нужна: " + tracked);

  // 17. Новая очередь: ответ сразу, график — следом (один раз с сайта ДТЭК), дальше — из базы
  m = await say(4041, "2.2", "Гена");
  show("новая очередь", m);
  assert.ok(to(m, 4041)[0].includes("Підписав на чергу 2.2") && to(m, 4041)[0].includes("беру її графік"), to(m, 4041).join("\n"));
  const f2 = m.filter((x) => x.uid === "4041")[1];
  assert.ok(f2.photos === 1 && f2.text.includes("Підписав на чергу 2.2") && f2.text.includes("Відключень немає"), f2.text);
  assert.equal(W.pages, 1);
  m = await say(4042, "2.2", "Лена");
  assert.ok(to(m, 4042).length === 1 && to(m, 4042)[0].includes("📅"), to(m, 4042).join("\n"));
  assert.equal(W.pages, 1, "вторая подписка на ту же очередь — из базы");

  // 18. Новая очередь, когда сайт лежит → график придёт после проверки
  W.fail = true;
  m = await say(4043, "1.1", "Оксана");
  assert.ok(to(m, 4043).some((t) => t.includes("не відповідає") && t.includes("після найближчої перевірки")), to(m, 4043).join("\n"));
  W.fail = false;
  at(D2, 9, 20); m = await tick();
  assert.ok(to(m, 4043).some((t) => t.includes("Графік черги 1.1")), JSON.stringify(to(m, 4043)));
  assert.ok(!to(m, 4041).some((t) => t.includes("Графік черги")), "старым подписчикам повторно не шлём");

  // 19. Погода: проверка кладёт прогноз в базу, ответ берёт его оттуда
  W.wx = true; W.wxCalls = 0;
  at(D2, 9, 40); await tick();
  const fetched = W.wxCalls;
  assert.ok(fetched >= 1, "проверка должна обновить прогноз");
  m = await say(2020, "🌤 Погода");
  assert.ok(m[0].photos === 1 && m[0].text.includes("Погода") && m[0].text.includes("від −3° до +4°"), JSON.stringify(m[0]));
  await (await import("fs/promises")).writeFile("/tmp/test-wx.png", Buffer.from(await m[0].png!.arrayBuffer()));
  // утро: альбом «график + погода», текст — подписью под альбомом (одно сообщение)
  m = await say(2020, "/morning");
  assert.ok(m.length === 1 && m[0].photos === 2 && m[0].text.includes("Доброго ранку") && m[0].text.includes("Погода"),
    JSON.stringify(m.map((x) => [x.photos, x.text.slice(0, 30)])));
  assert.equal(W.wxCalls, fetched, "ответ «Погода» — из базы");
  at(D2, 9, 55); await tick();
  assert.equal(W.wxCalls, fetched, "прогноз моложе часа не перекачиваем");
  // 20. Картинки: «Сегодня» — фото + тот же текст подписью, кнопки дней меняют подпись
  m = await say(111, "💡 Сьогодні");
  assert.equal(m.length, 1, JSON.stringify(m.map((x) => x.text)));
  assert.ok(m[0].photos === 1 && m[0].text.includes("📅 <b>Сьогодні") && JSON.stringify(m[0].markup).includes("day:1"), JSON.stringify(m[0]));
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
  assert.ok(m.some((x) => x.photos) && m.some((x) => x.text.includes("Доброго ранку")), JSON.stringify(m.map((x) => [x.photos, x.text.slice(0, 40)])));
  // 21. Геолокация при старте: кнопка в клавиатуре → «это твой дом?» → подписка
  const sayLoc = async (uid: number, lat: number, lon = 30.7) => {
    SENT.length = 0;
    await bot.handleWebhook({ update_id: ++uidN, message: { message_id: 100000 + uidN, chat: { id: uid, type: "private", first_name: "Гео" },
      location: { latitude: lat, longitude: lon } } }, store);
    return [...SENT];
  };
  m = await say(6060, "/start", "Гео");
  const kb0 = JSON.stringify(m.find((x) => x.uid === "6060")!.markup);
  assert.ok(kb0.includes('"request_location":true') && kb0.includes("🔢 Обрати чергу"), kb0);
  m = await sayLoc(6060, 46.1);
  show("геолокация", m);
  const conf = m.find((x) => x.text.includes("Схоже, це твій будинок"))!;
  assert.ok(conf && conf.text.includes("Лиманка, Перлинна 1/А") && conf.text.includes("черга <b>5.1</b>") && JSON.stringify(conf.markup).includes("geo:ok"), JSON.stringify(m));
  r = await cb(6060, "geo:ok");
  assert.ok(r.sent.some((x) => x.text.includes("Готово") && JSON.stringify(x.markup ?? {}).includes("💡 Сьогодні")), JSON.stringify(r.sent.map((x) => x.text)));
  assert.equal(JSON.parse(await store.hget("users", "6060")).subs.length, 1);

  // 22. По точке нашлась только улица → спросить номер дома
  await say(6061, "/start", "Гео2");
  m = await sayLoc(6061, 46.2);
  assert.ok(m.some((x) => x.text.includes("Ти на вулиці") && x.text.includes("Напиши номер будинку")), JSON.stringify(m.map((x) => x.text)));
  m = await say(6061, "1б");
  assert.ok(m.some((x) => x.text.includes("Перлинна 1/Б")), JSON.stringify(m.map((x) => x.text)));
  // 23. Точка, где дома нет в базе
  m = await sayLoc(6061, 46.3);
  assert.ok(m.some((x) => x.text.includes("не знайшов будинок")), JSON.stringify(m.map((x) => x.text)));

  // 24. Сменить адрес на очередь: «Мои адреса» → ✏️ → «3.2» → старый адрес убран, внизу снова меню
  m = await say(6060, "🏠 Мои адреса");
  const chg = JSON.parse(JSON.stringify(m[0].markup)).inline_keyboard[0][0].callback_data;
  assert.ok(chg.startsWith("chg:"), chg);
  r = await cb(6060, chg);
  assert.ok(r.sent[0].text.includes("Змінюємо") && JSON.stringify(r.sent[0].markup).includes("↩️ Скасувати"), JSON.stringify(r.sent));
  m = await say(6060, "3.2");
  assert.ok(m.some((x) => x.text.includes("Підписав на чергу 3.2") && JSON.stringify(x.markup ?? {}).includes("💡 Сьогодні")), JSON.stringify(m.map((x) => x.text)));
  assert.deepEqual(JSON.parse(await store.hget("users", "6060")).subs.map((x: any) => x.group || x.addr), ["GPV3.2"]);
  // 25. Отмена смены
  r = await cb(6060, "chg:GPV3.2");
  m = await say(6060, "↩️ Отмена");
  assert.ok(m[0].text.includes("нічого не змінюю") && JSON.stringify(m[0].markup).includes("💡 Сьогодні"), JSON.stringify(m));
  assert.deepEqual(JSON.parse(await store.hget("users", "6060")).subs.map((x: any) => x.group), ["GPV3.2"]);
  // 26. Добавить по геолокации
  r = await cb(6060, "add");
  assert.ok(JSON.stringify(r.sent[0].markup).includes('"request_location":true'));
  await sayLoc(6060, 46.1);
  r = await cb(6060, "geo:ok");
  assert.equal(JSON.parse(await store.hget("users", "6060")).subs.length, 2);

  // ошибка из жизни: ДТЕК не очищает запись, а меняет аварию на обычное «за графіком» — тоже отмена
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type: "Аварійні ремонтні роботи", start_date: "10:03 10.12.2026", end_date: "22:03 10.12.2026", sub_type_reason: ["GPV5.1"] };
  at(D2, 10, 5); m = await tick();
  assert.ok(m.some((x) => x.uid === "111" && x.text.includes("Орієнтовне відновлення: <b>10.12 о 22:03</b>")), JSON.stringify(m.map((x) => x.text)));
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type: "Стабілізаційне відключення (Згідно графіку погодинних відключень)",
    start_date: "12:00 10.12.2026", end_date: "14:30 10.12.2026", sub_type_reason: ["GPV5.1"] };
  at(D2, 10, 20); m = await tick();
  const c2 = m.find((x) => x.uid === "111" && x.text.includes("скасовано"));
  assert.ok(c2 && c2.text.includes("Далі — за звичайним графіком"), JSON.stringify(m.map((x) => x.text)));
  show("отмена аварийки", [c2!]);
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type_reason: ["GPV5.1"] };
  at(D2, 10, 35); m = await tick();
  assert.ok(!m.some((x) => x.text.includes("скасовано")), "обычная запись ушла — это не авария, сообщать нечего");

  // ошибка из жизни: ДТЕК внёс аварию соседним домам («1/Б»), а «1/А» оставил без записи — света нет у всех.
  // Дом «1» в другой очереди — его аварию не считаем.
  HOUSES["с. Лиманка|вул. Перлинна"]["1/Б"] = { sub_type: "Аварійні ремонтні роботи", start_date: "10:37 10.12.2026", end_date: "19:08 10.12.2026", sub_type_reason: ["GPV5.1"] };
  HOUSES["с. Лиманка|вул. Перлинна"]["1"] = { sub_type: "Аварійні ремонтні роботи", start_date: "09:00 10.12.2026", end_date: "12:00 10.12.2026", sub_type_reason: ["GPV2.2"] };
  at(D2, 10, 39); m = await tick();
  const near = m.find((x) => x.uid === "111" && x.text.includes("Аварія поруч з вами"));
  assert.ok(near && near.text.includes("сусідніх будинків: <b>1/Б</b>") && near.text.includes("Орієнтовне відновлення: <b>10.12 о 19:08</b>") &&
    !near.text.includes("<b>1, "), JSON.stringify(m.map((x) => x.text)));
  assert.ok(m.some((x) => x.uid === "222" && x.text.includes("Аварія поруч з вами")), "всем, кто подписан на 1/А");
  const area = m.find((x) => x.uid === "111" && x.text.includes("Аварія поруч у черзі 2.2"));
  assert.ok(area && area.text.includes("• Лиманка, Перлинна (буд. 1) · до 12:00"), JSON.stringify(m.map((x) => [x.uid, x.text.slice(0, 60)])));
  show("авария в районе для очереди без адреса", [area!]);
  assert.ok(!m.some((x) => x.uid === "1010" && x.text.includes("Аварія поруч")), "у самого 1/Б нет записи «по соседству» — у него своя авария");
  show("авария поруч", [near!]);
  m = await say(111, "📊 Зараз");
  assert.ok(to(m, 111).some((t) => t.includes("⚠️ Аварія поруч — ДТЕК показує її для буд. 1/Б, орієнтовно до 10.12 о 19:08")), to(m, 111).join("\n"));
  // «Сьогодні»: по графику свет есть, но авария важнее — так и пишем вместо «Зараз світло є»
  m = await say(111, "💡 Сьогодні");
  const tdy = to(m, 111).find((t) => t.includes("Сьогодні"))!;
  const blk = tdy.split("\n\n").find((x) => x.includes("черга <b>5.1</b>"))!;
  assert.ok(blk.includes("⚠️ <b>Аварія поруч — світла, найімовірніше, немає</b> · орієнтовно до 19:08") &&
    blk.includes("ДТЕК показує її для буд. 1/Б") && !blk.includes("Зараз світло є"), tdy);
  show("сьогодні при аварии поруч", [{ uid: "111", text: tdy } as any]);
  // у 111 есть ещё очередь 2.2 без адреса: дом «1» (черга 2.2) на той же улице с аварией — предупреждение «в районі»
  const b22 = tdy.split("\n\n").find((x) => x.includes("Черга <b>2.2</b>"))!;
  assert.ok(b22.includes("⚠️ <b>Аварія в черзі 2.2 поруч:</b> Лиманка, Перлинна (буд. 1) · до 12:00"), b22);
  // у 6060 очередь 3.2 без адреса и адрес в Лиманке: у 3.2 аварий нет, но в районе есть — мягкое предупреждение
  m = await say(6060, "📊 Зараз");
  const z = to(m, 6060).find((t) => t.includes("Що зараз"))!;
  assert.ok(z.includes("⚠️ Аварії в районі: Лиманка, Перлинна (буд. 1, 1/Б) · до 19:08") && z.includes("Чи зачепило чергу 3.2 — ДТЕК не повідомляє"), z);
  show("зараз: аварии в районе", [{ uid: "6060", text: z } as any]);
  at(D2, 10, 43); m = await tick(); // те же данные — второй раз не пишем
  assert.ok(!m.some((x) => x.text.includes("Аварія поруч")), JSON.stringify(m.map((x) => x.text)));
  HOUSES["с. Лиманка|вул. Перлинна"]["1/Б"] = { sub_type_reason: ["GPV5.1"] };
  HOUSES["с. Лиманка|вул. Перлинна"]["1"] = { sub_type_reason: ["GPV2.2"] };
  at(D2, 10, 47); m = await tick();
  const nearOff = m.find((x) => x.uid === "111" && x.text.includes("Аварію поруч скасовано"));
  assert.ok(nearOff && nearOff.text.includes("тривала 10 хв"), JSON.stringify(m.map((x) => x.text)));
  assert.ok(m.some((x) => x.uid === "111" && x.text.includes("Аварію поруч у черзі 2.2 скасовано")), JSON.stringify(m.map((x) => x.text)));
  assert.ok(DELETED.includes(near!.id!), "сообщение об аварии поруч заменяется отменой");

  // 27. Кнопка «🔍 Нема світла? Перевірити ДТЕК»: сразу на сайт
  const CHECK = "🔍 Нема світла? Перевірити ДТЕК";
  W.fact.data[ts(D2)] = { ...(W.fact.data[ts(D2)] || {}), "GPV5.1": hours([16, 17, 18]) };
  at(D2, 10, 50); W.pages = 0;
  m = await say(2020, CHECK);
  assert.equal(W.pages, 1, "кнопка идёт на сайт");
  let rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(rep.text.includes("Перевірив сайт ДТЕК") && JSON.stringify(rep.markup).includes('"check"'), rep.text);
  assert.ok(m.some((x) => x.uid === "2020" && x.text.includes("Дивлюся на сайті ДТЕК")), "сначала «дивлюся…»");
  m = await say(2020, CHECK); // сразу ещё раз — сайт не дёргаем, всё и так свежее
  assert.equal(W.pages, 1);
  rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(rep.text.includes("✅ Графік не змінився") && rep.text.includes("Аварій за адресою і поруч ДТЕК зараз не показує"), rep.text);
  show("кнопка: без изменений", [rep]);
  // график поменялся — сообщение «що змінилося» и ответ «графік змінився»
  W.fact.data[ts(D2)]["GPV5.1"] = hours([15, 16, 17, 18]); W.fact.update = "10.12.2026 10:58";
  at(D2, 11, 0); m = await say(2020, CHECK);
  assert.ok(m.some((x) => x.uid === "2020" && x.text.includes("ДТЕК змінив графік на сьогодні") && x.text.includes("✏️ 15:00–18:00 → <b>14:00–18:00</b>")),
    JSON.stringify(m.map((x) => x.text.slice(0, 80))));
  rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(rep.text.includes("🔄 <b>Графік змінився</b>"), rep.text);
  // авария по дому — видно сразу
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type: "Аварійні ремонтні роботи", start_date: "11:01 10.12.2026", end_date: "15:00 10.12.2026", sub_type_reason: ["GPV5.1"] };
  at(D2, 11, 5); m = await say(2020, CHECK);
  rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(rep.text.includes("⚠️ Аварійне відключення: Аварійні ремонтні роботи, орієнтовно до 10.12 о 15:00"), rep.text);
  show("кнопка: авария", [rep]);
  HOUSES["с. Лиманка|вул. Перлинна"]["1/А"] = { sub_type_reason: ["GPV5.1"] };
  // сайт блокирует бота: плановая проверка только что не прошла — кнопка не ждёт сайт, сразу отвечает по последнему графику
  W.fail = true;
  at(D2, 11, 20); await tick();
  at(D2, 11, 22); W.pages = 0;
  m = await say(2020, CHECK);
  rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(W.pages === 0 && rep.text.includes("не пускає бота") && rep.text.includes("останньої вдалої перевірки (о 11:05)"), rep.text);
  W.fail = false;
  // кнопка «🔍 Перевірити на сайті ДТЕК» под «Зараз»
  m = await say(2020, "📊 Зараз");
  assert.ok(JSON.stringify(m[0].markup).includes('"check"'), "под «Зараз» — кнопка проверки");

  // ошибка из жизни: ДТЕК снял запись об аварии, когда прошёл орієнтовний час, а света так и нет.
  // Это не «скасовано», а «ДТЕК прибрав запис», и кнопка проверки потом об этом напоминает.
  HOUSES["с. Лиманка|вул. Перлинна"]["1/Б"] = { sub_type: "Аварійні ремонтні роботи", start_date: "11:00 10.12.2026", end_date: "11:30 10.12.2026", sub_type_reason: ["GPV5.1"] };
  at(D2, 11, 26); m = await tick();
  assert.ok(m.some((x) => x.uid === "2020" && x.text.includes("Аварія поруч з вами")), JSON.stringify(m.map((x) => [x.uid, x.text.slice(0, 50)])));
  HOUSES["с. Лиманка|вул. Перлинна"]["1/Б"] = { sub_type_reason: ["GPV6.1"] };
  at(D2, 11, 45); m = await tick();
  const gone = m.find((x) => x.uid === "2020" && x.text.includes("ДТЕК прибрав запис про аварію поруч"));
  assert.ok(gone && gone.text.includes("Орієнтовний час відновлення (10.12 о 11:30) минув") && !gone.text.includes("скасовано"),
    JSON.stringify(m.map((x) => [x.uid, x.text.slice(0, 60)])));
  show("запись об аварии сняли после орієнтовного часу", [gone!]);
  at(D2, 11, 50); m = await say(2020, CHECK);
  rep = m.filter((x) => x.uid === "2020").pop()!;
  assert.ok(rep.text.includes("ДТЕК показував аварію поруч (буд. 1/Б) орієнтовно до 10.12 о 11:30, а потім просто прибрав запис"), rep.text);
  show("кнопка после снятой записи", [rep]);

  // ночью сайт проверяем раз в полчаса (экономия лимитов Vercel), днём — каждые 15 минут
  const D3 = "2026-12-11";
  at(D3, 2, 2); W.pages = 0; await tick();
  assert.equal(W.pages, 1, "первая ночная проверка");
  at(D3, 2, 17); await tick();
  assert.equal(W.pages, 1, "через 15 минут ночью — пропуск");
  at(D3, 2, 32); await tick();
  assert.equal(W.pages, 2, "через 30 минут — проверка");
  at(D3, 7, 2); await tick(); at(D3, 7, 17); await tick();
  assert.equal(W.pages, 4, "утром снова каждые 15 минут");

  // перерасход лимита Vercel: бот сам реже ходит на сайт и говорит об этом владельцу
  const owner = (await store.hget("meta", "owner"))!;
  assert.equal(await store.hincrby("usage", "d:test", 5), 5);
  assert.equal(await store.hincrby("usage", "d:test", 2.4), 7, "счётчик в базе прибавляет атомарно");
  await store.hdel("usage", "d:test");
  await store.hset("usage", { [`d:${D3}`]: String(20 * 60000) }); // 20 минут процессора за утро при норме 5 в день
  at(D3, 9, 2); W.pages = 0; m = await tick();
  assert.equal(W.pages, 0, "суровый режим: прошло меньше 2 часов с проверки — сайт не трогаем");
  const cpuMsg = m.find((x) => x.uid === owner && x.text.includes("Ліміти Vercel"));
  assert.ok(cpuMsg && cpuMsg.text.includes("раз на 2 години") && cpuMsg.text.includes("20.0 хв"), JSON.stringify(m.map((x) => x.text.slice(0, 80))));
  assert.ok(!m.some((x) => x.uid !== owner && x.text.includes("Ліміти")), "остальным — ничего");
  show("перерасход лимита", [cpuMsg!]);
  at(D3, 9, 20); m = await tick();
  assert.equal(W.pages, 1, "через 2 часа — проверка");
  m = await say(Number(owner), "/admin");
  assert.ok(m[0].text.includes("Ліміти Vercel") && m[0].text.includes("Сьогодні: <b>20.0 хв</b> з норми 5.0 хв"), m[0].text);
  await store.hdel("usage", `d:${D3}`);
  at(D3, 9, 32); m = await tick();
  assert.ok(!m.some((x) => x.text.includes("Ліміти Vercel")), "возврат к обычной частоте — без сообщений (видно в /admin)");
  assert.equal(await store.hget("meta", "cpu_mode"), "roomy");
  // снова перерасход в тот же день — второй раз не пишем
  await store.hset("usage", { [`d:${D3}`]: String(20 * 60000) });
  at(D3, 9, 47); m = await tick();
  assert.equal(await store.hget("meta", "cpu_mode"), "strict");
  assert.ok(!m.some((x) => x.text.includes("Ліміти Vercel")), "о «суворому» — не чаще раза в день");
  await store.hdel("usage", `d:${D3}`);
  at(D3, 10, 2); await tick();
  // режимы по темпу расхода
  const { cpuInfo } = await import("../lib/usage");
  const noon = localToMs(D3) + 12 * 3600e3;
  assert.equal(cpuInfo({}, noon).mode, "roomy");
  assert.equal(cpuInfo({ [`d:${D3}`]: String(2.5 * 60000) }, noon).mode, "normal", "полдня, 2,5 хв — ровно норма");
  assert.equal(cpuInfo({ [`d:${D3}`]: String(3.5 * 60000) }, noon).mode, "eco");
  assert.equal(cpuInfo({ [`d:${D3}`]: String(6 * 60000) }, noon).mode, "strict");
  // запас на возврат: из «економного» в «ощадний» — только когда расход ниже 80% нормы, иначе режим прыгает
  assert.equal(cpuInfo({ [`d:${D3}`]: String(2.3 * 60000) }, noon, "eco").mode, "eco", "0,92 нормы — остаёмся");
  assert.equal(cpuInfo({ [`d:${D3}`]: String(1.9 * 60000) }, noon, "eco").mode, "normal", "0,76 нормы — можно чаще");
  assert.equal(cpuInfo({ [`d:${D3}`]: String(2.3 * 60000) }, noon, "roomy").mode, "normal", "хуже — сразу");

  // 28. /admin — статистика только владельцу (первый, кто нажал /start)
  const ownerId = await store.hget("meta", "owner");
  m = await say(Number(ownerId), "/admin");
  assert.ok(m[0].text.includes("Статистика") && m[0].text.includes("Користувачів: <b>") && m[0].text.includes("(ти)") &&
    m[0].text.includes("Сайт ДТЕК"), m[0].text);
  show("админка", [m[0]]);
  r = await cb(Number(ownerId), "admin");
  assert.ok(r.edits[0]?.text.includes("Статистика"));
  m = await say(2020, "/admin");
  assert.ok(!m.some((x) => x.text.includes("Статистика")), "чужим статистику не показываем");
  r = await cb(2020, "admin");
  assert.ok(!r.edits.length);

  // старые русские кнопки (клавиатура ещё не обновилась) продолжают работать
  m = await say(2020, "📊 Сейчас");
  assert.ok(m[0].text.includes("Що зараз"), m[0].text);
  m = await say(2020, "⚙️ Настройки");
  assert.ok(m[0].text.includes("Налаштування"), m[0].text);
  // напоминания — по-прежнему текстом (без картинок)
  console.log("\nNEXT-ВЕРСИЯ: ВСЁ ОК");
};
main().catch((e) => { console.error(e); process.exit(1); });
