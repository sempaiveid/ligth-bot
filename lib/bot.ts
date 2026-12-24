import { createHash } from "crypto";
import {
  CRON_SECRET, FAIL_ALERT_AFTER, LEAD_MIN, LOOKAHEAD_MIN, MAX_SUBS, MORNING_ON, MORNING_TIME, NOTIFY_ON,
  ON_GRACE_MIN, REFRESH_MIN, DEFAULT_CITY,
} from "./config";
import { AddressError, addrId, addrLabel, houseInfo, parseUserText, resolveText, type HouseInfo, type Resolved } from "./address";
import { resolveGeo, reverseGeocode } from "./geo";
import { Dtek, SourceError } from "./dtek";
import {
  bar, dayTitle, diffDay, fmtDay, offMinutes, fmtDur, fmtEnd, groupDays, horizonOf, intervals, isUnscheduled, LEGEND, relDay, Sched, shortDay,
  showGroup, tIdx, timeline,
} from "./schedule";
import { getStore, type Store } from "./store";
import { CAPTION_MAX, deleteMsgs, makeSender, tgSoft, visibleLen, type Sender, type SendOpts } from "./telegram";
import { addDays, diffDays, hhmm, localToMs, now, parts, today } from "./time";
import { cpuInfo, MODE_NAME, oldUsageFields, recordUsage, siteGap, type CpuInfo, type CpuMode } from "./usage";
import { prewarmCard, renderCard, type CardData } from "./card";
import { warmWeather, weatherInfo, weatherText } from "./weather";
import { renderWeatherCard } from "./wxcard";

// ================================================================ состояние

type Sub = { addr?: string; group?: string; since: number };
type Settings = { lead?: number; morning?: boolean; on?: boolean; quiet?: boolean };
type User = {
  name: string; subs: Sub[]; joined: number; settings?: Settings;
  replace?: string; // «Сменить»: ключ подписки, которую заменит следующая
  adding?: boolean; // «➕ Добавить»: ждём адрес / геолокацию / очередь
  geo?: Resolved; // дом, найденный по геолокации, — ждёт «Да, это мой дом»
  geoStreet?: { city: string; street: string }; // улица по геолокации — ждём номер дома
};
type Addr = Resolved & {
  group: string | null; home: string; near?: string;
  /** Запись об аварии пропала уже после орієнтовного часу — ремонт мог и не закончиться. */
  gone?: { near: boolean; end: string; houses: string[]; at: number };
};
type State = {
  users: Record<string, User>; addrs: Record<string, Addr>; gsched: Record<string, Sched>;
  meta: Record<string, string>; sent: Record<string, string>; pending: Record<string, string[]>;
  msgs: Record<string, Record<string, number[]>>; // uid → слот → id сообщений бота (чтобы убирать старые)
  area: Record<string, string>; // «c:<нас. пункт>» → аварии на известных улицах; «u:<uid>:<черга>» → что уже сообщили
  usage: Record<string, string>; // «d:<дата>» → мс процессора за день (лимиты Vercel)
};
/** Авария на улице: дома с одинаковой записью ДТЕК. */
type AreaItem = { street: string; houses: string[]; sub: string; start: string; end: string; groups: string[] };

const parseAll = <T>(h: Record<string, string>): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(h || {})) {
    try { out[k] = JSON.parse(v); } catch { /* битая запись */ }
  }
  return out;
};

async function loadState(store: Store): Promise<State> {
  const all = await store.hgetallMany(["users", "addrs", "gsched", "meta", "sent", "pending", "msgs", "area", "usage"]);
  const { users, addrs, gsched, meta, sent, pending, msgs, area, usage } = all;
  return {
    users: parseAll<User>(users), addrs: parseAll<Addr>(addrs), gsched: parseAll<Sched>(gsched),
    meta: meta || {}, sent: sent || {}, pending: parseAll<string[]>(pending), msgs: parseAll<Record<string, number[]>>(msgs),
    area: area || {}, usage: usage || {},
  };
}

class Ctx {
  prompted = new Set<string>();
  houseErr = new Map<string, string>(); // «нас. пункт|вулиця» → ошибка запроса домов в этом заходе
  dtek: Dtek;
  log: [string, string][] = [];
  send: Sender;
  constructor(public store: Store, public st: State) {
    this.dtek = new Dtek(store);
    this.send = makeSender(async (uid) => {
      delete this.st.users[uid];
      await this.store.hdel("users", uid);
      await this.store.hdel("msgs", uid);
    }, this.log);
  }
  /** Сообщения пользователя (нажатия кнопок), которые убрать, когда придёт ответ. */
  incoming: Record<string, number[]> = {};
  /**
   * Отправить в «слот»: прошлое сообщение этого слота удаляется (и нажатие кнопки, на которое это ответ).
   * Слоты: kb — сообщение с клавиатурой; screen — ответ на кнопку; temp — «ищу…»;
   * power:<очередь> — напоминание/«свет включили»; sched:<очередь> — изменения графика; morning; addr:<адрес>.
   */
  async put(uid: string, slot: string, text: string, opts: SendOpts = {}): Promise<number[] | null> {
    const ids = await this.send(uid, text, opts);
    if (!ids) return null;
    const m = (this.st.msgs[uid] ||= {});
    const drop = [...(m[slot] || []), ...(this.incoming[uid] || [])];
    delete this.incoming[uid];
    m[slot] = ids;
    await this.saveMsgs(uid);
    await deleteMsgs(uid, drop.filter((x) => !ids.includes(x)));
    return ids;
  }
  async clear(uid: string, ...slots: string[]) {
    const m = this.st.msgs[uid];
    const drop = slots.flatMap((sl) => m?.[sl] || []);
    if (!drop.length) return;
    for (const sl of slots) delete m[sl];
    await this.saveMsgs(uid);
    await deleteMsgs(uid, drop);
  }
  async flushIncoming() {
    for (const [uid, ids] of Object.entries(this.incoming)) await deleteMsgs(uid, ids);
    this.incoming = {};
  }
  saveMsgs = (uid: string) => this.store.hset("msgs", { [uid]: JSON.stringify(this.st.msgs[uid] || {}) });
  get fact(): any { return this.dtek.fact; }
  saveUser = (uid: string) => this.store.hset("users", { [uid]: JSON.stringify(this.st.users[uid]) });
  saveAddr = (aid: string) => this.store.hset("addrs", { [aid]: JSON.stringify(this.st.addrs[aid]) });
  saveGroup = (g: string) => this.store.hset("gsched", { [g]: JSON.stringify(this.st.gsched[g]) });
  owner = async (text: string, opts?: SendOpts) => { if (this.st.meta.owner) await this.send(this.st.meta.owner, text, opts); };
}

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ================================================================ настройки пользователя

const LEADS = [30, 60, 90, 120];
const prefs = (u?: User) => ({
  lead: u?.settings?.lead ?? LEAD_MIN,
  morning: MORNING_ON && u?.settings?.morning !== false,
  on: NOTIFY_ON && u?.settings?.on !== false,
  quiet: u?.settings?.quiet !== false,
});

// ================================================================ подписки

const subGroup = (st: State, s: Sub) => (s.addr ? st.addrs[s.addr]?.group ?? null : s.group ?? null);
const subKey = (s: Sub) => s.addr || s.group || "";
const subLabel = (st: State, s: Sub) =>
  s.addr && st.addrs[s.addr] ? addrLabel(st.addrs[s.addr]) : `черга ${showGroup(s.group || "?")}`;

type GInfo = { labels: string[]; since: number; addrs: string[] };
function userGroups(st: State, uid: string): Record<string, GInfo> {
  const out: Record<string, GInfo> = {};
  for (const s of st.users[uid]?.subs || []) {
    const g = subGroup(st, s);
    if (!g) continue;
    const e = (out[g] ||= { labels: [], since: Infinity, addrs: [] });
    if (s.addr && st.addrs[s.addr]) { e.labels.push(addrLabel(st.addrs[s.addr])); e.addrs.push(s.addr); }
    e.since = Math.min(e.since, s.since || 0);
  }
  return out;
}
function subscribers(st: State, g: string): Record<string, GInfo> {
  const out: Record<string, GInfo> = {};
  for (const uid of Object.keys(st.users)) { const ug = userGroups(st, uid); if (ug[g]) out[uid] = ug[g]; }
  return out;
}
const addrUsers = (st: State, aid: string) =>
  Object.entries(st.users).filter(([, u]) => u.subs?.some((s) => s.addr === aid)).map(([uid]) => uid);
const usedGroups = (st: State) => new Set(Object.keys(st.users).flatMap((uid) => Object.keys(userGroups(st, uid))));
const groupLine = (g: string, labels: string[]) =>
  labels.length ? `🏠 ${esc(labels.join("; "))} · черга <b>${showGroup(g)}</b>` : `🔌 Черга <b>${showGroup(g)}</b>`;
function userCity(st: State, uid: string): string {
  for (const s of st.users[uid]?.subs || []) if (s.addr && st.addrs[s.addr]) return st.addrs[s.addr].city;
  return DEFAULT_CITY;
}
const personName = (c: any) =>
  ([c.first_name, c.last_name].filter(Boolean).join(" ") || "без імені") + (c.username ? ` (@${c.username})` : "");
const homeUnscheduled = (a?: Addr) => !!a?.home && isUnscheduled(a.home.split("|")[0]);
/** «⚠️ Аварійне відключення: причина, орієнтовно до 11.12 о 22:03» */
const emLine = (a: Addr) => {
  const [sub, , end] = a.home.split("|");
  return `⚠️ Аварійне відключення: ${esc(sub)}` + (end ? `, орієнтовно до ${esc(dtekTime(end))}` : "");
};
/** «1/А» → 1, «11/корп.4» → 11, «Б/Н» → null */
const houseNo = (h: string) => { const m = String(h).match(/^\s*(\d+)/); return m ? Number(m[1]) : null; };
const NEAR_HOUSES = 10; // «по соседству»: номера домов отличаются не больше чем на столько
/**
 * Аварии у соседей. ДТЕК вносит аварию не во все дома на линии: например, «1» и «3» с аварией, а «1/А» — без записи,
 * хотя света нет у всех. Берём дома той же улицы и той же очереди с близкими номерами.
 * Подпись: «тип|начало|конец|дом,дом».
 */
function nearSig(houses: Record<string, any>, a: Addr): string {
  const mine = houseNo(a.house);
  const found = new Map<string, string[]>();
  for (const [h, rec] of Object.entries(houses || {})) {
    if (h === a.house) continue;
    const info = houseInfo(rec);
    if (!info.subType || !isUnscheduled(info.subType)) continue;
    if (a.group && info.groups.length && !info.groups.includes(a.group)) continue;
    const n = houseNo(h);
    if (mine !== null && (n === null || Math.abs(n - mine) > NEAR_HOUSES)) continue;
    const k = [info.subType, info.start, info.end].join("|");
    found.set(k, [...(found.get(k) || []), h]);
  }
  if (!found.size) return "";
  // основная запись — у которой больше всего домов
  const [k, hs] = [...found.entries()].sort((x, y) => y[1].length - x[1].length)[0];
  const sorted = hs.sort((x, y) => (houseNo(x) ?? 1e9) - (houseNo(y) ?? 1e9) || x.localeCompare(y));
  return `${k}|${sorted.join(",")}`;
}
/** Орієнтовний час відновлення уже прошёл (с запасом 10 минут). */
const expired = (end: string) => { const ms = dtekMs(end); return !!ms && now() >= ms - 10 * 60000; };
/** Запись пропала после орієнтовного часу: не «скасовано», а «ДТЕК зняв запис — проверь, есть ли свет». */
const emGoneText = (where: string, end: string, houses: string[] = []) =>
  `ℹ️ <b>ДТЕК прибрав запис про аварію${houses.length ? " поруч" : ""}</b>\n\n${where}\n\n` +
  `Орієнтовний час відновлення (${esc(dtekTime(end))}) минув, і запису${houses.length ? ` для буд. ${esc(housesList(houses))}` : ""} більше немає. ` +
  "Це не завжди означає, що ремонт закінчили.\n\n" +
  "Світло є — все гаразд. Якщо ні — аварію, найімовірніше, ще не усунули, а ДТЕК не оновив дані: " +
  "натисни «🔍 Нема світла? Перевірити ДТЕК», і я напишу, щойно з'явиться новий запис.";
/** Для кнопки проверки: недавняя авария, запись о которой ДТЕК снял после орієнтовного часу. */
const goneLine = (a?: Addr) => {
  if (!a?.gone || now() - a.gone.at > 24 * 3600e3) return "";
  const what = a.gone.near ? `аварію поруч (буд. ${esc(housesList(a.gone.houses))})` : "аварію за адресою";
  return `ℹ️ ДТЕК показував ${what} орієнтовно до ${esc(dtekTime(a.gone.end))}, а потім просто прибрав запис. ` +
    "Якщо світла досі нема — схоже, її ще не усунули";
};
const nearCore = (sig: string) => sig.split("|").slice(0, 3).join("|"); // без списка домов
const nearHouses = (sig: string) => (sig.split("|")[3] || "").split(",").filter(Boolean);
const housesList = (hs: string[]) => hs.length > 6 ? `${hs.slice(0, 6).join(", ")} та ще ${hs.length - 6}` : hs.join(", ");
const nearActive = (a?: Addr) => !!a?.near && !homeUnscheduled(a);
/** «⚠️ Аварія поруч: буд. 1, 3, орієнтовно до 19.12 о 09:08» */
const nearLine = (a: Addr) => {
  const [, , end] = a.near!.split("|");
  return `⚠️ Аварія поруч — ДТЕК показує її для буд. ${esc(housesList(nearHouses(a.near!)))}` +
    (end ? `, орієнтовно до ${esc(dtekTime(end))}` : "") + ". Для вашого будинку запису немає, але лінія, найімовірніше, спільна";
};
/** Строки про аварии по адресам (своя или у соседей). */
const emLines = (st: State, addrs: string[]) => addrs.flatMap((aid) => {
  const a = st.addrs[aid];
  return homeUnscheduled(a) ? [emLine(a)] : nearActive(a) ? [nearLine(a)] : [];
});
/** Населённые пункты адресов пользователя: там и ищем «аварії в районі» для очередей без адреса. */
const userCities = (st: State, uid: string) =>
  [...new Set((st.users[uid]?.subs || []).map((x) => x.addr && st.addrs[x.addr]?.city).filter(Boolean) as string[])];
const areaItems = (st: State, city: string): AreaItem[] => { try { return JSON.parse(st.area[`c:${city}`] || "[]"); } catch { return []; } };
const placeLabel = (city: string, street: string) => addrLabel({ city, street, house: "" }).trim();
/** «Лиманка, Перлинна (буд. 1, 3) · до 09:08» */
const areaPlace = (city: string, it: AreaItem, td: string) =>
  `${esc(placeLabel(city, it.street))} (буд. ${esc(housesList(it.houses))})` + (it.end ? ` · до ${esc(emEnd(it.end, td))}` : "");
/** Записи одной улицы — в одну строку: все дома, самое позднее время восстановления. */
function mergeStreets(xs: { city: string; it: AreaItem }[]): { city: string; it: AreaItem }[] {
  const m = new Map<string, { city: string; it: AreaItem }>();
  for (const x of xs) {
    const k = `${x.city}|${x.it.street}`;
    const y = m.get(k);
    if (!y) { m.set(k, { city: x.city, it: { ...x.it, houses: [...x.it.houses] } }); continue; }
    y.it.houses = [...new Set([...y.it.houses, ...x.it.houses])]
      .sort((p, q) => (houseNo(p) ?? 1e9) - (houseNo(q) ?? 1e9) || p.localeCompare(q));
    if ((dtekMs(x.it.end) || 0) > (dtekMs(y.it.end) || 0)) y.it.end = x.it.end;
  }
  return [...m.values()];
}
/** Аварии вокруг для очереди без адреса: та же очередь на улицах, которые знает бот, — или просто аварии в районе. */
function areaFor(st: State, uid: string, g: string) {
  const all = userCities(st, uid).flatMap((city) => areaItems(st, city).map((it) => ({ city, it })));
  return { same: all.filter((x) => x.it.groups.includes(g)), other: all.filter((x) => !x.it.groups.includes(g)) };
}
function areaLines(st: State, uid: string, g: string, t: number): string[] {
  const td = today(t);
  const { same, other } = areaFor(st, uid, g);
  const list = (xs: { city: string; it: AreaItem }[]) => {
    const ys = mergeStreets(xs);
    return ys.slice(0, 3).map((x) => areaPlace(x.city, x.it, td)).join("; ") + (ys.length > 3 ? ` та ще ${ys.length - 3}` : "");
  };
  if (same.length) return [`⚠️ <b>Аварія в черзі ${showGroup(g)} поруч:</b> ${list(same)}`,
    "<i>Це будинки твоєї черги неподалік. Точно за твоїм будинком скажу, якщо додаси адресу.</i>"];
  if (other.length) return [`⚠️ Аварії в районі: ${list(other)}`,
    `<i>Чи зачепило чергу ${showGroup(g)} — ДТЕК не повідомляє. Щоб знати точно, додай адресу.</i>`];
  return [];
}
const inWords = (ms: number) => (ms < 60000 ? "менше хвилини" : fmtDur(ms / 60000));

// ================================================================ кнопки

const BTN = { today: "💡 Сьогодні", tomorrow: "📅 Завтра", now: "📊 Зараз", weather: "🌤 Погода", my: "🏠 Мої адреси", settings: "⚙️ Налаштування",
  loc: "📍 Знайти за геолокацією", pick: "🔢 Обрати чергу", cancel: "↩️ Скасувати", check: "🔍 Нема світла? Перевірити ДТЕК" };
/** Клавиатура выбора дома: геолокация (только с телефона), очередь, отмена. */
const chooseKb = (cancel: boolean) => ({
  keyboard: [[{ text: BTN.loc, request_location: true }], [{ text: BTN.pick }], ...(cancel ? [[{ text: BTN.cancel }]] : [])],
  resize_keyboard: true, is_persistent: true, input_field_placeholder: "Або адреса: Лиманка, Перлинна, 1а",
});
/** Сейчас внизу клавиатура выбора дома (нет адресов, «➕ Добавить» или «✏️ Сменить»). */
const choosing = (u?: User) => !u?.subs?.length || !!u?.replace || !!u?.adding;
const MAIN_KB = {
  keyboard: [[{ text: BTN.today }, { text: BTN.tomorrow }], [{ text: BTN.now }, { text: BTN.weather }],
    [{ text: BTN.my }, { text: BTN.settings }], [{ text: BTN.check }]],
  resize_keyboard: true, is_persistent: true, input_field_placeholder: "Адреса або черга, наприклад 5.1",
};
const inline = (rows: { text: string; data: string }[][]) =>
  ({ inline_keyboard: rows.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) });
const dayKb = (sel: 0 | 1) => inline([[
  { text: sel === 0 ? "• Сьогодні •" : "Сьогодні", data: "day:0" },
  { text: sel === 1 ? "• Завтра •" : "Завтра", data: "day:1" },
]]);
const QUEUES = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"];
const queueKb = () => inline([0, 1, 2].map((r) => QUEUES.slice(r * 4, r * 4 + 4).map((q) => ({ text: q, data: `q:${q}` }))));
const startKb = () => inline([[{ text: "🔢 Обрати чергу", data: "pick" }]]);

function myKb(st: State, uid: string) {
  const subs = st.users[uid]?.subs || [];
  const rows = subs.map((s) => [
    { text: `✏️ ${subLabel(st, s)}`.slice(0, 60), data: `chg:${subKey(s)}` },
    { text: "✖️", data: `del:${subKey(s)}` },
  ]);
  if (subs.length < MAX_SUBS) rows.push([{ text: "➕ Додати адресу або чергу", data: "add" }]);
  return inline(rows);
}
function settingsKb(u: User) {
  const p = prefs(u), yes = (b: boolean) => (b ? "✅" : "▫️");
  const rows = [[{ text: `⏰ Попереджати за ${fmtDur(p.lead)}`, data: "set:lead" }]];
  if (MORNING_ON) rows.push([{ text: `${yes(p.morning)} Ранкове зведення ${MORNING_TIME}`, data: "set:morning" }]);
  if (NOTIFY_ON) rows.push([{ text: `${yes(p.on)} «Світло увімкнули»`, data: "set:on" }]);
  rows.push([{ text: `${yes(p.quiet)} Вночі без звуку (23–7)`, data: "set:quiet" }]);
  return inline(rows);
}

// ================================================================ тексты

const featuresText = () =>
  "Що я роблю:\n" +
  "⏰ попереджаю перед відключенням\n" +
  (NOTIFY_ON ? "💡 пишу, коли за графіком вмикають світло\n" : "") +
  "🔄 повідомляю, коли ДТЕК змінює графік, і надсилаю графік на завтра\n" +
  "⚠️ попереджаю про аварійні відключення за адресою" +
  (MORNING_ON ? `\n☀️ близько ${MORNING_TIME} — зведення: світло й погода на день` : "");

/** Как указать дом. geo — внизу есть кнопка геолокации. */
const howTo = (geo: boolean) => "Як знайти твій будинок:\n" +
  (geo ? `📍 <b>Геолокація</b> — кнопка «${BTN.loc}» внизу, адресу знайду сам\n` : "") +
  "🏠 <b>Адреса</b> одним рядком — <i>Лиманка, Перлинна, 1а</i>\n<i>Одесу можна не писати: Дерибасівська, 5</i>\n" +
  "🔢 <b>Черга</b> — якщо знаєш номер, наприклад <i>5.1</i>";

const HELP = "<b>Як користуватися</b>\n" +
  `Кнопки внизу: ${[BTN.today, BTN.tomorrow, BTN.now, BTN.weather, BTN.my, BTN.settings].join(" · ")}\n\n` +
  "Додати адресу — просто надішли її, наприклад «Лиманка, Перлинна, 1а», геолокацію або номер черги «5.1».\n\n" +
  "Команди: /today /tomorrow /status /weather /morning /my /settings /stop";

function myText(st: State, uid: string): string {
  const subs = st.users[uid]?.subs || [];
  if (!subs.length) return "У тебе поки немає адрес.\n\n" + howTo(true);
  return ["🏠 <b>Твої адреси й черги</b>", "", ...subs.map((s, i) => {
    const g = subGroup(st, s);
    const tail = g && s.addr ? ` — черга <b>${showGroup(g)}</b>` : g ? "" : " — <i>поза графіком</i>";
    return `${i + 1}. ${esc(subLabel(st, s))}${tail}`;
  }), "", "<i>✏️ — змінити адресу чи чергу, ✖️ — видалити. До 5 адрес.</i>"].join("\n");
}

function welcomeText(st: State, uid: string): string {
  const has = !!st.users[uid]?.subs?.length;
  return [`👋 <b>Привіт! Це «${BOT_NAME}»</b>`, "Графіки відключень <b>ДТЕК Одеські електромережі</b>.", "",
    featuresText(), "", has ? myText(st, uid) : howTo(true)].join("\n");
}

/** «📅 Сегодня · ср 09.12» */
function dayHead(d: string, td: string): string {
  const [a, b] = dayTitle(d, td).split(", ");
  return b ? `📅 <b>${a}</b> · ${b}` : `📅 <b>${a}</b>`;
}

/** Отключения дня в рамке (цитата Telegram). */
function dayQuote(slots: string | null | undefined): string {
  if (!slots) return "<blockquote>⏳ ДТЕК ще не опублікував графік</blockquote>";
  const ivs = intervals(slots);
  if (!ivs.length) return "<blockquote>🟢 Відключень немає — світло весь день</blockquote>";
  const off = ivs.filter(([, , k]) => k === "0").reduce((a, [s, e]) => a + (e - s), 0) * 30;
  const lines = ivs.map(([s, e, k]) => (k === "0"
    ? `🔴 <b>${tIdx(s)}–${tIdx(e)}</b> · ${fmtDur((e - s) * 30)}`
    : `🟡 ${tIdx(s)}–${tIdx(e)} · можливо`));
  if (off) lines.push(`⏱ Усього без світла: <b>${fmtDur(off)}</b>`);
  return `<blockquote>${lines.join("\n")}</blockquote>`;
}

/** День: заголовок, (квадратики, если нет картинки), отключения в рамке. */
const dayBlock = (slots: string | null | undefined, d: string, td: string, withBar: boolean) =>
  [dayHead(d, td), withBar && slots ? bar(slots) : "", dayQuote(slots)].filter(Boolean).join("\n");

function scheduleBlock(st: State, g: string, t: string, withBar = true): string {
  const sched = st.gsched[g] || {};
  const days = Object.keys(sched).sort().filter((d) => diffDays(d, t) >= 0);
  return days.length ? days.map((d) => dayBlock(sched[d], d, t, withBar)).join("\n\n") : "⏳ Графіка поки немає.";
}

/** «🟢 Сейчас свет есть · отключение в 21:00» / «🔴 Сейчас света нет · до 14:30, ещё 2 ч» */
/** Авария, которая идёт прямо сейчас по адресам очереди: своя или у соседей. */
function activeEm(st: State, addrs: string[], t: number): { near: boolean; end: string; houses: string[] } | null {
  for (const aid of addrs) {
    const a = st.addrs[aid];
    if (!a) continue;
    const own = homeUnscheduled(a);
    const sig = own ? a.home : nearActive(a) ? a.near! : "";
    if (!sig) continue;
    const [, start, end] = sig.split("|");
    const sm = dtekMs(start);
    if (sm && t < sm - 60000) continue; // ещё не началась
    return { near: !own, end, houses: own ? [] : nearHouses(sig) };
  }
  return null;
}
/** «09:08 19.12.2026» → «09:08» (сегодня) или «19.12 о 09:08». */
const emEnd = (end: string, td: string) => {
  const ms = dtekMs(end);
  return ms && today(ms) === td ? hhmm(ms) : dtekTime(end);
};

function nowStatus(st: State, g: string, t: number, addrs: string[] = []): string {
  const td = today(t);
  const tl = timeline(st.gsched[g] || {});
  const cur = tl.find((x) => x.k === "0" && x.s <= t && t < x.e);
  const next = tl.find((x) => x.k === "0" && x.s > t);
  const dd = next ? diffDays(parts(next.s).date, td) : 0;
  const when = !next ? "" : dd === 0 ? `о ${hhmm(next.s)}` : dd === 1 ? `завтра о ${hhmm(next.s)}` : `${relDay(parts(next.s).date, td)} о ${hhmm(next.s)}`;
  const em = activeEm(st, addrs, t);
  if (em) {
    // авария важнее графика: по графику свет «есть», а на деле его нет
    const till = em.end ? ` · орієнтовно до ${esc(emEnd(em.end, td))}` : "";
    const head = em.near
      ? `⚠️ <b>Аварія поруч — світла, найімовірніше, немає</b>${till}\n<i>ДТЕК показує її для буд. ${esc(housesList(em.houses))}</i>`
      : `⚠️ <b>Аварійне відключення</b>${till}`;
    const sched = cur ? `🗓 За графіком теж відключення до ${fmtEnd(cur.e, td)}` : next ? `🗓 За графіком наступне відключення ${when}` : "";
    return head + (sched ? `\n${sched}` : "");
  }
  if (cur) return `🔴 <b>Зараз світла немає</b> · до ${fmtEnd(cur.e, td)}, ще ${inWords(cur.e - t)}`;
  if (!next) return "🟢 <b>Зараз світло є</b>";
  return `🟢 <b>Зараз світло є</b> · відключення ${when}`;
}

const currentOff = (st: State, g: string, t: number) =>
  timeline(st.gsched[g] || {}).find((x) => x.k === "0" && x.s <= t && t < x.e);

function reminderText(line: string, s: number, e: number, t: number): string {
  const ref = parts(s).date;
  const head = s - t >= 60000 ? `⏰ <b>Через ${inWords(s - t)} відключення</b>` : "🔴 <b>Зараз за графіком немає світла</b>";
  return `${head}\n${line}\n\n🔴 <b>${hhmm(s)} – ${fmtEnd(e, ref)}</b> · ${fmtDur((e - s) / 60000)}\n💡 Світло за графіком повернеться о <b>${fmtEnd(e, ref)}</b>`;
}

function nextLine(tl: ReturnType<typeof timeline>, after: number, t: number): string {
  const later = tl.find((x) => x.k === "0" && x.s >= after);
  if (!later) return "✨ Далі відключень у графіку немає";
  return `⏭ Наступне: <b>${relDay(parts(later.s).date, today(t))} ${hhmm(later.s)}–${fmtEnd(later.e, parts(later.s).date)}</b>` +
    (later.s > t ? ` · через ${inWords(later.s - t)}` : "");
}

function powerOnText(st: State, line: string, iv: { s: number; e: number }, tl: ReturnType<typeof timeline>, idx: number,
  addrs: string[], t: number): string {
  const { s, e } = iv;
  const lines = [`💡 <b>Світло увімкнули</b> · ${hhmm(e)}`, line, "",
    `Без світла було ${fmtDur((e - s) / 60000)} (${hhmm(s)}–${fmtEnd(e, parts(s).date)})`];
  const nxt = tl[idx + 1];
  if (nxt && nxt.k === "?" && nxt.s === e) lines.push(`🟡 Але до ${fmtEnd(nxt.e, parts(e).date)} можливе відключення`);
  lines.push(nextLine(tl, e, t));
  for (const aid of addrs) {
    const a = st.addrs[aid];
    if (homeUnscheduled(a)) lines.push(`⚠️ Але ДТЕК показує за адресою: ${esc(a.home.split("|")[0])}`);
    else if (nearActive(a)) lines.push(`⚠️ Але ДТЕК показує аварію поруч (буд. ${esc(housesList(nearHouses(a.near!)))})`);
  }
  return lines.join("\n");
}

function statusText(st: State, uid: string, t: number): string {
  const ug = userGroups(st, uid);
  const lines = ["📊 <b>Що зараз</b>"];
  for (const [g, info] of Object.entries(ug)) {
    lines.push("", groupLine(g, info.labels));
    const tl = timeline(st.gsched[g] || {});
    const cur = tl.find((x) => x.k === "0" && x.s <= t && t < x.e);
    lines.push(...emLines(st, info.addrs)); // авария важнее графика — первой строкой
    if (!info.addrs.length) lines.push(...areaLines(st, uid, g, t));
    lines.push(cur ? `🔴 <b>Світла немає</b> за графіком до <b>${fmtEnd(cur.e, today(t))}</b> · ще ${inWords(cur.e - t)}`
      : "🟢 <b>Світло є</b> за графіком");
    lines.push(nextLine(tl, cur ? cur.e : t, t));
  }
  if (!Object.keys(ug).length) lines.push("", howTo(true));
  const foot: string[] = [];
  if (st.meta.fact_at) foot.push(`перевірено ${hhmm(+st.meta.fact_at)}`);
  if (st.meta.last_update) foot.push(`ДТЕК оновив ${esc(st.meta.last_update)}`);
  if (foot.length) lines.push("", `<i>${foot.join(" · ")}</i>`);
  if (+st.meta.fail) lines.push(`⚠️ <i>Останні ${st.meta.fail} спроб отримати графік не вдалися</i>`);
  return lines.join("\n");
}

/** «Сегодня»/«Завтра». withBar — когда картинки нет, добавить квадратики и легенду. */
function dayText(st: State, uid: string, day: string, td: string, withBar = false): string {
  const ug = Object.entries(userGroups(st, uid));
  if (!ug.length) return "У тебе поки немає адрес.\n\n" + howTo(true);
  const t = now();
  const blocks = ug.map(([g, info]) => {
    const slots = st.gsched[g]?.[day];
    return [groupLine(g, info.labels), day === td ? nowStatus(st, g, t, info.addrs) : "",
      ...(day === td && !info.addrs.length ? areaLines(st, uid, g, t) : []), withBar && slots ? bar(slots) : "", dayQuote(slots)]
      .filter(Boolean).join("\n");
  });
  return [dayHead(day, td), ...blocks].join("\n\n") + (withBar ? `\n${LEGEND}` : "");
}

function settingsText(u: User): string {
  const p = prefs(u);
  return ["⚙️ <b>Налаштування</b>", "Натисни на пункт, щоб змінити.", "",
    `⏰ Попереджаю за <b>${fmtDur(p.lead)}</b> до відключення`,
    "<i>Графік перевіряю раз на 15 хвилин, тому нагадування може прийти трохи раніше.</i>"].join("\n");
}

const WD_FULL = ["Понеділок", "Вівторок", "Середа", "Четвер", "Пʼятниця", "Субота", "Неділя"];
const MONTHS = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

async function morningText(ctx: Ctx, uid: string, t: number, withBar = false): Promise<string> {
  const st = ctx.st, p = parts(t), day = p.date;
  const out = [`☀️ <b>Доброго ранку!</b> · ${WD_FULL[p.wd]}, ${p.d} ${MONTHS[p.m - 1]}`];
  for (const [g, info] of Object.entries(userGroups(st, uid))) {
    const slots = st.gsched[g]?.[day];
    const lines = [groupLine(g, info.labels), nowStatus(st, g, t, info.addrs), withBar && slots ? bar(slots) : "", dayQuote(slots)];
    if (!activeEm(st, info.addrs, t)) lines.push(...emLines(st, info.addrs));
    if (!info.addrs.length) lines.push(...areaLines(st, uid, g, t));
    out.push(lines.filter(Boolean).join("\n"));
  }
  out.push(await weatherText(ctx.store, userCity(st, uid), day, p.h));
  return out.join("\n\n");
}

// ================================================================ статистика (только владельцу)

/** /admin: пользователи, очереди, сколько уведомлений ушло, как дела с сайтом ДТЕК. Видит только владелец бота. */
function adminText(st: State, t: number): string {
  const td = today(t);
  const when = (ms: number) => {
    if (!ms) return "—";
    const d = today(ms);
    return `${d === td ? "сьогодні" : relDay(d, td)} о ${hhmm(ms)}`;
  };
  const users = Object.entries(st.users).sort(([, a], [, b]) => (a.joined || 0) - (b.joined || 0));
  const active = users.filter(([, u]) => u.subs?.length);
  const fresh = users.filter(([, u]) => u.joined && t - u.joined < 7 * 86400e3);
  const groups: Record<string, number> = {};
  for (const [uid] of active) for (const g of Object.keys(userGroups(st, uid))) groups[g] = (groups[g] || 0) + 1;
  const kinds: Record<string, number> = { rem: 0, on: 0, morning: 0 };
  for (const [k, v] of Object.entries(st.sent)) {
    if (t - Number(v) > 86400e3) continue;
    const p = k.split("|");
    const kind = p[1] === "morning" ? "morning" : p[2];
    if (kind in kinds) kinds[kind]++;
  }
  const fail = Number(st.meta.fail || 0);
  const lines = [
    "📈 <b>Статистика</b> · <i>бачиш тільки ти</i>", "",
    `👥 Користувачів: <b>${users.length}</b> · з адресами: ${active.length} · нових за тиждень: ${fresh.length}`,
    `🔢 Черги: ${Object.entries(groups).sort().map(([g, n]) => `${showGroup(g)} — ${n}`).join(" · ") || "—"}`,
    `🏠 Адрес у базі: ${Object.keys(st.addrs).length}`,
    `📨 За добу: нагадувань ${kinds.rem} · «світло увімкнули» ${kinds.on} · ранкових ${kinds.morning}`,
    "", "📡 <b>Сайт ДТЕК</b>",
    `${fail ? "⚠️" : "✅"} Остання вдала перевірка: ${when(Number(st.meta.fact_at || 0))}` +
      (st.meta.last_source ? ` <i>(${esc(st.meta.last_source)})</i>` : ""),
    `🕒 Остання спроба: ${when(Number(st.meta.last_tick || 0))}`,
  ];
  if (fail) lines.push(`❌ Невдалих поспіль: <b>${fail}</b>` + (st.meta.last_err ? `\n<i>${esc(String(st.meta.last_err).slice(0, 160))}</i>` : ""));
  if (st.meta.last_update) lines.push(`🔄 ДТЕК оновлював графік: ${esc(updWhen(st.meta.last_update, td))}`);
  const cpu = cpuInfo(st.usage, t, st.meta.cpu_mode as CpuMode | undefined);
  lines.push("", "⚙️ <b>Ліміти Vercel</b> (4 год процесора на місяць)",
    `Сьогодні: <b>${fmtCpu(cpu.todayMs)}</b> з норми ${fmtCpu(cpu.dayBudgetMs)} · за 30 днів: ${fmtCpu(cpu.last30Ms)}`,
    `Режим: ${MODE_NAME[cpu.mode]}`,
    "<i>Це оцінка бота; точні цифри — Vercel → Usage.</i>");
  lines.push("", "👤 <b>Хто користується</b>");
  users.slice(0, 30).forEach(([uid, u], i) => {
    const subs = (u.subs || []).map((x) => esc(subLabel(st, x))).join("; ") || "<i>без адрес</i>";
    const since = u.joined ? ` · з ${parts(u.joined).date.slice(8, 10)}.${parts(u.joined).date.slice(5, 7)}` : "";
    lines.push(`${i + 1}. <b>${esc(u.name)}</b>${uid === st.meta.owner ? " (ти)" : ""}${since}\n    ${subs}`);
  });
  if (users.length > 30) lines.push(`… і ще ${users.length - 30}`);
  return lines.join("\n");
}

// ================================================================ картинки

const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Данные для картинки очереди: сегодня и завтра, «сейчас», статус. Всё из базы. */
function cardData(st: State, g: string, info: GInfo, t: number): CardData {
  const td = today(t), p = parts(t);
  const tl = timeline(st.gsched[g] || {});
  const cur = tl.find((x) => x.k === "0" && x.s <= t && t < x.e);
  const next = tl.find((x) => x.k === "0" && x.s > t);
  const nextDay = next ? diffDays(parts(next.s).date, td) : 99;
  const em = activeEm(st, info.addrs, t);
  const status = em ? { on: false, text: `${em.near ? "Аварія поруч" : "Аварія"}${em.end ? ` · до ${emEnd(em.end, td)}` : ""}` }
    : cur ? { on: false, text: `Немає світла · до ${fmtEnd(cur.e, td)}` }
    : { on: true, text: nextDay === 0 ? `Світло є · до ${hhmm(next!.s)}` : nextDay === 1 ? `Світло є · до завтра ${hhmm(next!.s)}` : "Світло є" };
  return {
    title: `Черга ${showGroup(g)}`,
    subtitle: info.labels.length ? short(info.labels.join("; "), 42) : undefined,
    status,
    days: [td, addDays(td, 1)].map((d) => {
      const [label, sub] = dayTitle(d, td).split(", ");
      return { label, sub, slots: st.gsched[g]?.[d] ?? null, nowMin: d === td ? p.h * 60 + p.mi : undefined };
    }),
    foot: st.meta.fact_at ? `перевірено ${hhmm(+st.meta.fact_at)}` : undefined,
  };
}

/** Картинки по всем очередям пользователя. Не получилось нарисовать — просто без картинок. */
async function cardsFor(st: State, uid: string, t: number, only?: string): Promise<Buffer[]> {
  try {
    return await Promise.all(Object.entries(userGroups(st, uid)).filter(([g]) => !only || g === only)
      .map(([g, info]) => renderCard(cardData(st, g, info, t))));
  } catch (e: any) {
    console.log("картинка:", String(e?.message || e).slice(0, 300));
    return [];
  }
}

/** Картинка погоды для города пользователя. Не вышло — без неё (текст всё равно будет). */
async function weatherCards(st: State, store: Store, uid: string, t: number): Promise<Buffer[]> {
  try {
    const day = today(t);
    const info = await weatherInfo(store, userCity(st, uid), day);
    return [await renderWeatherCard({ info, dayLabel: dayHead(day, day).replace(/<\/?b>|📅 /g, ""), nowHour: parts(t).h })];
  } catch (e: any) {
    console.log("картинка погоды:", String(e?.message || e).slice(0, 200));
    return [];
  }
}

/** Утро: картинки графиков + картинка погоды, текст — подписью под альбомом. */
async function morningMsg(ctx: Ctx, uid: string, t: number): Promise<{ text: string; photos: Buffer[] }> {
  const [sched, wx] = await Promise.all([cardsFor(ctx.st, uid, t), weatherCards(ctx.st, ctx.store, uid, t)]);
  return { text: await morningText(ctx, uid, t, !sched.length), photos: [...sched, ...wx] };
}

// ================================================================ сообщения пользователей

/** График очереди есть в базе? Если очередь новая (на неё ещё никто не подписан) — один раз берём с сайта ДТЭК. */
async function ensureGroup(ctx: Ctx, g: string): Promise<boolean> {
  if (ctx.st.gsched[g]) return true;
  if (!ctx.fact && !(await ctx.dtek.ready())) return false;
  ctx.st.gsched[g] = groupDays(ctx.fact, g, today());
  await ctx.store.hsetnx("gsched", g, JSON.stringify(ctx.st.gsched[g]));
  return true;
}

/** Подписка добавлена: одно сообщение с картинкой и графиком. Если очередь новая — пока берём график, висит «беру график…». */
async function sendSubscribed(ctx: Ctx, uid: string, g: string, head: string, td: string) {
  if (!ctx.st.gsched[g]) {
    await ctx.put(uid, "temp", `${head}⏳ На чергу ${showGroup(g)} ще ніхто не підписаний — беру її графік із сайту ДТЕК…`);
    if (!(await ensureGroup(ctx, g))) {
      await ctx.put(uid, "kb", `${head}⏳ Сайт ДТЕК зараз не відповідає. Підписку зберіг — графік надішлю після найближчої перевірки (вона раз на 15 хвилин).`,
        { markup: MAIN_KB });
      return void (await ctx.clear(uid, "temp", "screen"));
    }
  }
  const t = now();
  const photos = await cardsFor(ctx.st, uid, t, g);
  await ctx.put(uid, "kb", `${head}${nowStatus(ctx.st, g, t, userGroups(ctx.st, uid)[g]?.addrs)}\n\n${scheduleBlock(ctx.st, g, td, !photos.length)}${doneTail}`,
    { markup: MAIN_KB, photos });
  await ctx.clear(uid, "temp", "screen");
}

const doneTail = "\n\n✨ <i>Далі я пишу сам: попереджу заздалегідь і скажу, коли увімкнуть світло. Кнопки — внизу.</i>";

/** Подписка добавлена/найдена: «✏️ Сменить» — убрать старую; режимы выбора дома — сбросить. */
function finishChoice(u: User, newKey: string) {
  if (u.replace && u.replace !== newKey) u.subs = u.subs.filter((s) => subKey(s) !== u.replace);
  delete u.replace; delete u.adding; delete u.geo; delete u.geoStreet;
}

/** Ответ, после которого внизу снова главное меню (если адреса есть). */
async function backToMenu(ctx: Ctx, uid: string, text: string) {
  const u = ctx.st.users[uid];
  await ctx.put(uid, "kb", text, { markup: u.subs.length ? MAIN_KB : chooseKb(false) });
  await ctx.clear(uid, "screen", "temp");
}

const tooMany = (u: User) => u.subs.length >= MAX_SUBS && !u.replace;
const errMarkup = (u: User) => (u.subs.length && !choosing(u) ? startKb() : undefined);

async function addSubscription(ctx: Ctx, uid: string, text: string, fromPending = false) {
  const st = ctx.st, u = st.users[uid];
  const p = parseUserText(text);
  if (!p || p.kind === "need_house") {
    return void (await ctx.put(uid, "screen", (p ? "🤔 Бракує номера будинку.\n\n" : "🤔 Не зрозумів.\n\n") + howTo(choosing(u)),
      { markup: errMarkup(u) }));
  }
  if (p.kind === "ask_sub") {
    return void (await ctx.put(uid, "screen", `Уточни підчергу ${p.n}:`, {
      markup: inline([[{ text: `${p.n}.1`, data: `q:${p.n}.1` }, { text: `${p.n}.2`, data: `q:${p.n}.2` }]]),
    }));
  }
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можна до ${MAX_SUBS} адрес. Видали зайву в «${BTN.my}».`));
  const t = now(), td = today(t);
  if (p.kind === "group") {
    if (u.subs.some((s) => s.group === p.group)) {
      finishChoice(u, p.group);
      await ctx.saveUser(uid);
      return void (await backToMenu(ctx, uid, `Черга <b>${showGroup(p.group)}</b> вже є в «${BTN.my}».`));
    }
    u.subs.push({ group: p.group, since: t });
    finishChoice(u, p.group);
    await ctx.saveUser(uid);
    return void (await sendSubscribed(ctx, uid, p.group, `✅ <b>Підписав на чергу ${showGroup(p.group)}</b>\n\n`, td));
  }
  await findAndSubscribe(ctx, uid, p.city, p.street, p.house, text, fromPending);
}

/** Найти дом в базе ДТЭК (справочник и дома — из кэша в базе) и подписать. */
async function findAndSubscribe(ctx: Ctx, uid: string, city: string, street: string, house: string, text: string, fromPending = false) {
  const st = ctx.st, u = st.users[uid];
  if (!fromPending) await ctx.put(uid, "temp", "🔎 Шукаю адресу в базі ДТЕК…");
  let res: Resolved, info: HouseInfo;
  try {
    res = await resolveText(ctx.dtek, city, street, house);
    info = houseInfo((await ctx.dtek.houses(res.city, res.street))[res.house]);
  } catch (e: any) {
    if (e instanceof AddressError) {
      await ctx.put(uid, "screen", `🤔 ${esc(e.message)}\n\n${howTo(choosing(u))}`, { markup: errMarkup(u) });
      return void (await ctx.clear(uid, "temp"));
    }
    console.log("поиск адреса:", String(e?.message || e).slice(0, 300));
    if (!fromPending) {
      const pend = [...(st.pending[uid] || []), text];
      st.pending[uid] = pend;
      await ctx.store.hset("pending", { [uid]: JSON.stringify(pend) });
      await ctx.put(uid, "screen", "⏳ Сайт ДТЕК зараз не відповідає. Адресу запамʼятав — перевірю під час наступної перевірки графіка й напишу.");
      await ctx.clear(uid, "temp");
    }
    return;
  }
  await subscribeAddress(ctx, uid, res, info);
}

/** Подписать на найденный дом. */
async function subscribeAddress(ctx: Ctx, uid: string, res: Resolved, info: HouseInfo) {
  const st = ctx.st, u = st.users[uid];
  const t = now(), td = today(t);
  const aid = addrId(res);
  if (u.subs.some((s) => s.addr === aid)) {
    finishChoice(u, aid);
    await ctx.saveUser(uid);
    return void (await backToMenu(ctx, uid, `Ця адреса вже є: <b>${esc(addrLabel(res))}</b>.`));
  }
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можна до ${MAX_SUBS} адрес. Видали зайву в «${BTN.my}».`));
  const g = info.groups[0] || null;
  const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
  st.addrs[aid] = { ...res, group: g, home: sig };
  await ctx.saveAddr(aid);
  u.subs.push({ addr: aid, since: t });
  finishChoice(u, aid);
  await ctx.saveUser(uid);
  const label = esc(addrLabel(res));
  if (!g) {
    return void (await backToMenu(ctx, uid, `✅ Додав <b>${label}</b>.\nДТЕК не відносить цей будинок до жодної черги — за графіком його ` +
      "не відключають. Якщо буде аварійне відключення, повідомлю."));
  }
  let msg = `✅ <b>Готово!</b>\n🏠 ${label} → черга <b>${showGroup(g)}</b>\n\n`;
  if (sig && isUnscheduled(info.subType)) msg += `⚠️ Зараз аварійне відключення: ${esc(info.subType)}` +
    (info.end ? `, орієнтовно до ${esc(dtekTime(info.end))}` : "") + "\n\n";
  await sendSubscribed(ctx, uid, g, msg, td);
}

const streetLabel = (city: string, street: string) => addrLabel({ city, street, house: "" }).trim();

/** Пришла геолокация: точка → адрес на карте → дом в базе ДТЭК → «Это твой дом?». */
async function handleLocation(ctx: Ctx, uid: string, loc: { latitude: number; longitude: number }) {
  const u = ctx.st.users[uid];
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можна до ${MAX_SUBS} адрес. Видали зайву в «${BTN.my}».`));
  await ctx.put(uid, "temp", "📍 Шукаю адресу за геолокацією…");
  let r;
  try {
    r = await resolveGeo(ctx.dtek, await reverseGeocode(loc.latitude, loc.longitude));
  } catch (e: any) {
    console.log("геолокация:", String(e?.message || e).slice(0, 300));
    await ctx.put(uid, "screen", "😕 Не вдалося визначити адресу: карта або сайт ДТЕК зараз не відповідають.\n\n" + howTo(false));
    return void (await ctx.clear(uid, "temp"));
  }
  if (r.kind === "addr") {
    u.geo = r.res; delete u.geoStreet;
    await ctx.saveUser(uid);
    const g = r.groups[0];
    await ctx.put(uid, "screen", `📍 <b>Схоже, це твій будинок:</b>\n🏠 ${esc(addrLabel(r.res))}` +
      (g ? ` → черга <b>${showGroup(g)}</b>` : " <i>(поза чергами)</i>") +
      "\n\n<i>Геолокація буває неточною — перевір номер будинку.</i>", {
      markup: inline([[{ text: "✅ Так, це мій будинок", data: "geo:ok" }], [{ text: "✏️ Інший номер будинку", data: "geo:house" }]]),
    });
  } else if (r.kind === "street") {
    u.geoStreet = { city: r.city, street: r.street }; delete u.geo;
    await ctx.saveUser(uid);
    await ctx.put(uid, "screen", `📍 Ти на вулиці <b>${esc(streetLabel(r.city, r.street))}</b>.\n\n✍️ Напиши номер будинку — наприклад <i>1а</i>.`);
  } else {
    const where = r.place?.display ? `\n<i>На карті: ${esc(r.place.display)}</i>` : "";
    await ctx.put(uid, "screen", `😕 За цією точкою не знайшов будинок у базі ДТЕК.${where}\n\n${howTo(false)}`);
  }
  await ctx.clear(uid, "temp");
}

const HOUSE_ONLY = /^\d+\s*[/\-]?\s*[а-яіїєґa-z]?(?:\/\S+)?$/iu;

/** Текст кнопки/команды → действие. */
function intent(text: string): string {
  const low = text.toLowerCase().trim();
  const cmd = low.startsWith("/") ? low.split(/\s+/)[0].split("@")[0] : "";
  if (cmd) return cmd;
  const byBtn: Record<string, string> = {
    [BTN.today.toLowerCase()]: "/today", [BTN.tomorrow.toLowerCase()]: "/tomorrow", [BTN.now.toLowerCase()]: "/status",
    [BTN.weather.toLowerCase()]: "/weather", [BTN.my.toLowerCase()]: "/my", [BTN.settings.toLowerCase()]: "/settings",
    [BTN.pick.toLowerCase()]: "/pick", [BTN.cancel.toLowerCase()]: "/cancel", [BTN.check.toLowerCase()]: "/check",
    "нема світла": "/check", "перевірити": "/check", "перевірити дтек": "/check",
    // те же кнопки словами и старые русские кнопки — у кого клавиатура ещё не обновилась
    "сьогодні": "/today", "сегодня": "/today", "завтра": "/tomorrow", "погода": "/weather", "статус": "/status",
    "зараз": "/status", "сейчас": "/status", "налаштування": "/settings", "настройки": "/settings",
    "мої адреси": "/my", "мои адреса": "/my", "скасувати": "/cancel", "отмена": "/cancel",
    "обрати чергу": "/pick", "выбрать очередь": "/pick",
  };
  // без эмодзи в начале: «💡 Сегодня» → «сегодня»
  return byBtn[low] || byBtn[low.replace(/^[^\p{L}\d]+/u, "").trim()] || "";
}

async function handleMessage(ctx: Ctx, msg: any) {
  const st = ctx.st;
  const chat = msg.chat || {};
  if (chat.type !== "private" || !chat.id) return;
  const uid = String(chat.id), text = String(msg.text || "").trim();
  const loc = msg.location && Number.isFinite(msg.location.latitude) ? msg.location : null;
  if (!text && !loc) return;
  if (Number.isInteger(msg.message_id)) ctx.incoming[uid] = [msg.message_id]; // уберём, когда придёт ответ
  if (!st.users[uid]) {
    st.users[uid] = { name: personName(chat), subs: [], joined: now() };
    await ctx.saveUser(uid);
    if (await ctx.store.hsetnx("meta", "owner", uid)) st.meta.owner = uid;
    else { st.meta.owner ||= (await ctx.store.hget("meta", "owner")) || ""; await ctx.owner(`👤 До бота приєднався(лась): <b>${esc(personName(chat))}</b>`); }
  }
  const u = st.users[uid];
  if (loc) return void (await handleLocation(ctx, uid, loc));
  const cmd = intent(text);
  const t = now(), td = today(t);
  // улица найдена по геолокации — ждём номер дома
  if (u.geoStreet && !cmd) {
    if (HOUSE_ONLY.test(text)) {
      const gs = u.geoStreet;
      return void (await findAndSubscribe(ctx, uid, gs.city, gs.street, text.replace(/\s+/g, ""), `${gs.city}, ${gs.street}, ${text}`));
    }
    delete u.geoStreet;
    await ctx.saveUser(uid);
  }
  const needsSubs = ["/today", "/tomorrow", "/status", "/morning", "/check"].includes(cmd);
  if (needsSubs && !u.subs.length) {
    if (!ctx.prompted.has(uid)) { await ctx.put(uid, "screen", "У тебе поки немає адрес.\n\n" + howTo(true)); ctx.prompted.add(uid); }
    return;
  }
  switch (true) {
    case cmd === "/start":
      if (ctx.prompted.has(uid) && !u.subs.length) return;
      ctx.prompted.add(uid);
      if (u.replace || u.adding || u.geo || u.geoStreet) { delete u.replace; delete u.adding; delete u.geo; delete u.geoStreet; await ctx.saveUser(uid); }
      if (u.subs.length) { await ctx.put(uid, "kb", welcomeText(st, uid), { markup: MAIN_KB }); return void (await ctx.clear(uid, "screen")); }
      // новичок: внизу — «📍 Найти по геолокации» и «🔢 Выбрать очередь», или просто адрес текстом
      await ctx.put(uid, "kb", welcomeText(st, uid), { markup: chooseKb(false) });
      return void (await ctx.clear(uid, "screen"));
    case cmd === "/pick":
      return void (await ctx.put(uid, "screen", "🔢 <b>Обери свою чергу</b>\n<i>Її можна дізнатися на сайті ДТЕК або просто надіслати мені адресу.</i>", { markup: queueKb() }));
    case cmd === "/cancel":
      delete u.replace; delete u.adding; delete u.geo; delete u.geoStreet;
      await ctx.saveUser(uid);
      return void (await backToMenu(ctx, uid, u.subs.length ? "↩️ Добре, нічого не змінюю." : "Надішли адресу, геолокацію або обери чергу."));
    case cmd === "/help": await ctx.put(uid, "kb", HELP, { markup: MAIN_KB }); return void (await ctx.clear(uid, "screen"));
    case cmd === "/my" || cmd === "/list": return void (await ctx.put(uid, "screen", myText(st, uid), { markup: myKb(st, uid) }));
    case cmd === "/settings": return void (await ctx.put(uid, "screen", settingsText(u), { markup: settingsKb(u) }));
    case cmd.startsWith("/del"): {
      const n = Number(cmd.slice(4) || text.split(/\s+/)[1] || "");
      let done = "";
      if (Number.isInteger(n) && n >= 1 && n <= u.subs.length) {
        const [gone] = u.subs.splice(n - 1, 1);
        await ctx.saveUser(uid);
        done = `🗑 Видалив: ${esc(subLabel(st, gone))}\n\n`;
      }
      return void (await ctx.put(uid, "screen", done + myText(st, uid), { markup: myKb(st, uid) }));
    }
    case cmd === "/stop":
      delete st.users[uid];
      await ctx.store.hdel("users", uid);
      await ctx.put(uid, "kb", "👋 Відписав від усіх сповіщень. Щоб повернутися — натисни /start.", { markup: { remove_keyboard: true } });
      return void (await ctx.clear(uid, "screen", "temp"));
    case cmd === "/today" || cmd === "/tomorrow": {
      const sel = cmd === "/tomorrow" ? 1 : 0;
      const photos = await cardsFor(st, uid, t);
      return void (await ctx.put(uid, "screen", dayText(st, uid, addDays(td, sel), td, !photos.length), { markup: dayKb(sel), photos }));
    }
    case cmd === "/status":
      return void (await ctx.put(uid, "screen", statusText(st, uid, t), { markup: inline([[{ text: "🔍 Перевірити на сайті ДТЕК", data: "check" }]]) }));
    case cmd === "/check": return void (await checkNow(ctx, uid));
    case cmd === "/weather": {
      const [text, photos] = await Promise.all([weatherText(ctx.store, userCity(st, uid), td, parts(t).h), weatherCards(st, ctx.store, uid, t)]);
      return void (await ctx.put(uid, "screen", text, { photos }));
    }
    case cmd === "/morning": {
      const mm = await morningMsg(ctx, uid, t);
      return void (await ctx.put(uid, "screen", mm.text, { photos: mm.photos }));
    }
    case cmd === "/admin" && uid === st.meta.owner:
      return void (await ctx.put(uid, "screen", adminText(st, t), { markup: inline([[{ text: "🔄 Оновити", data: "admin" }]]) }));
    case cmd.startsWith("/"):
      if (u.subs.length) { await ctx.put(uid, "kb", HELP, { markup: MAIN_KB }); return void (await ctx.clear(uid, "screen")); }
      return void (await ctx.put(uid, "screen", HELP));
    default: return addSubscription(ctx, uid, text);
  }
}

/** Нажатие inline-кнопки. */
async function handleCallback(ctx: Ctx, cq: any) {
  const st = ctx.st;
  const uid = String(cq.from?.id || cq.message?.chat?.id || "");
  const chatId = cq.message?.chat?.id, mid = cq.message?.message_id;
  const data = String(cq.data || "");
  const edit = (text: string, markup?: any) =>
    tgSoft("editMessageText", { chat_id: chatId, message_id: mid, text, parse_mode: "HTML",
      link_preview_options: { is_disabled: true }, ...(markup ? { reply_markup: markup } : {}) });
  let toast = "", answered = false;
  const u = st.users[uid];
  if (!u) {
    await tgSoft("answerCallbackQuery", { callback_query_id: cq.id, text: "Натисни /start" });
    return;
  }
  const t = now(), td = today(t);
  if (data.startsWith("day:")) {
    const sel = data === "day:1" ? 1 : 0;
    const photo = !!cq.message?.photo;
    // текст без картинки рядом (картинку не удалось нарисовать) — с квадратиками; после альбома картинок — без
    const withPics = photo || (ctx.st.msgs[uid]?.screen?.length || 0) > 1;
    const body = dayText(st, uid, sel ? addDays(td, 1) : td, td, !withPics);
    if (photo && visibleLen(body) <= CAPTION_MAX) {
      await tgSoft("editMessageCaption", { chat_id: chatId, message_id: mid, caption: body, parse_mode: "HTML", reply_markup: dayKb(sel) });
    } else if (photo) {
      await ctx.put(uid, "screen", body, { markup: dayKb(sel) });
    } else {
      await edit(body, dayKb(sel));
    }
  } else if (data === "pick") {
    await ctx.put(uid, "screen", "🔢 <b>Обери свою чергу</b>\n<i>Її можна дізнатися на сайті ДТЕК або просто надіслати мені адресу.</i>", { markup: queueKb() });
  } else if (data.startsWith("q:")) {
    await addSubscription(ctx, uid, data.slice(2));
  } else if (data === "admin") {
    if (uid === st.meta.owner) await edit(adminText(st, t), inline([[{ text: "🔄 Оновити", data: "admin" }]]));
    toast = "Оновлено";
  } else if (data === "check") {
    // ответить на нажатие сразу — проверка займёт 10–20 секунд
    await tgSoft("answerCallbackQuery", { callback_query_id: cq.id, text: "Дивлюся на сайті ДТЕК…" });
    answered = true;
    await checkNow(ctx, uid);
  } else if (data === "add") {
    // внизу — геолокация / очередь / отмена; дальше — адрес текстом или кнопкой
    if (u.subs.length >= MAX_SUBS) toast = `Можна до ${MAX_SUBS} адрес — спершу видали зайву`;
    else {
      u.adding = true; delete u.replace;
      await ctx.saveUser(uid);
      await ctx.put(uid, "kb", `➕ <b>Нова адреса або черга</b>\n\n${howTo(true)}`, { markup: chooseKb(true) });
      await ctx.clear(uid, "screen");
    }
  } else if (data.startsWith("chg:")) {
    const key = data.slice(4);
    const sub = u.subs.find((s) => subKey(s) === key);
    if (!sub) toast = "Цієї адреси вже немає";
    else {
      u.replace = key; delete u.adding;
      await ctx.saveUser(uid);
      await ctx.put(uid, "kb", `✏️ <b>Змінюємо:</b> ${esc(subLabel(st, sub))}\n\nНа що змінити?\n${howTo(true)}`, { markup: chooseKb(true) });
      await ctx.clear(uid, "screen");
    }
  } else if (data === "geo:ok") {
    if (!u.geo) toast = "Це вже неактуально — надішли геолокацію ще раз";
    else {
      const res = u.geo;
      try {
        const info = houseInfo((await ctx.dtek.houses(res.city, res.street))[res.house]);
        await subscribeAddress(ctx, uid, res, info);
      } catch (e: any) {
        console.log("геолокация → подписка:", String(e?.message || e).slice(0, 200));
        toast = "Сайт ДТЕК не відповів — спробуй ще раз";
      }
    }
  } else if (data === "geo:house") {
    if (u.geo) { u.geoStreet = { city: u.geo.city, street: u.geo.street }; delete u.geo; await ctx.saveUser(uid); }
    if (!u.geoStreet) toast = "Надішли геолокацію ще раз";
    else await edit(`✍️ Напиши номер будинку на вулиці <b>${esc(streetLabel(u.geoStreet.city, u.geoStreet.street))}</b> — наприклад <i>1а</i>.`);
  } else if (data.startsWith("del:")) {
    const key = data.slice(4);
    const i = u.subs.findIndex((s) => subKey(s) === key);
    if (i >= 0) {
      const [gone] = u.subs.splice(i, 1);
      await ctx.saveUser(uid);
      toast = `Видалив: ${subLabel(st, gone)}`.slice(0, 190);
    }
    if (!u.subs.length) { // адресов не осталось — внизу снова выбор дома
      await ctx.put(uid, "kb", `Адрес не залишилося.\n\n${howTo(true)}`, { markup: chooseKb(false) });
      await ctx.clear(uid, "screen");
    } else await edit(myText(st, uid), myKb(st, uid));
  } else if (data.startsWith("set:")) {
    const s = (u.settings ||= {}), p = prefs(u);
    const what = data.slice(4);
    if (what === "lead") s.lead = LEADS[(LEADS.indexOf(p.lead) + 1) % LEADS.length];
    if (what === "morning") s.morning = !p.morning;
    if (what === "on") s.on = !p.on;
    if (what === "quiet") s.quiet = !p.quiet;
    await ctx.saveUser(uid);
    toast = "Зберіг ✅";
    await edit(settingsText(u), settingsKb(u));
  }
  if (!answered) await tgSoft("answerCallbackQuery", { callback_query_id: cq.id, ...(toast ? { text: toast } : {}) });
}

// ================================================================ изменения на сайте → уведомления

/** Время ДТЕК «10:03 11.12.2026» → «11.12 о 10:03» (что не узнали — как есть). */
function dtekTime(s: string): string {
  const m = s.match(/(\d{1,2}):(\d{2})\s+(\d{2})\.(\d{2})(?:\.\d{4})?/) || null;
  const r = s.match(/(\d{2})\.(\d{2})(?:\.\d{4})?\s+(\d{1,2}):(\d{2})/) || null;
  if (m) return `${m[3]}.${m[4]} о ${m[1].padStart(2, "0")}:${m[2]}`;
  if (r) return `${r[1]}.${r[2]} о ${r[3].padStart(2, "0")}:${r[4]}`;
  return s;
}
function dtekMs(s?: string): number | null {
  if (!s) return null;
  const m = s.match(/(\d{1,2}):(\d{2})\s+(\d{2})\.(\d{2})\.(\d{4})/);
  const r = s.match(/(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})/);
  const [h, mi, d, mo, y] = m ? [m[1], m[2], m[3], m[4], m[5]] : r ? [r[4], r[5], r[1], r[2], r[3]] : [];
  return y ? localToMs(`${y}-${mo}-${d}`, +h, +mi) : null;
}

async function refreshAddresses(ctx: Ctx) {
  const st = ctx.st;
  const used = new Set(Object.values(st.users).flatMap((u) => (u.subs || []).filter((s) => s.addr).map((s) => s.addr!)));
  const fetched = new Map<string, Record<string, any>>(); // «нас. пункт|вулиця» → дома
  const failedCities = new Set<string>(); // там «аварії в районі» не пересчитываем — данные неполные
  for (const aid of [...used].sort()) {
    const a = st.addrs[aid];
    if (!a) continue;
    let rec: any, street: Record<string, any>;
    try {
      const err = ctx.houseErr.get(`${a.city}|${a.street}`);
      if (err) throw new Error(err); // не ответила при общем заходе — повторно браузер не открываем
      street = await ctx.dtek.houses(a.city, a.street, true);
      fetched.set(`${a.city}|${a.street}`, street);
      rec = street[a.house];
    } catch (e: any) {
      // одна улица не ответила — остальные адреса всё равно проверяем
      console.log("дома:", String(e?.message || e).slice(0, 200));
      failedCities.add(a.city);
      continue;
    }
    if (!rec) continue;
    const info = houseInfo(rec);
    const newg = info.groups[0] || null;
    let changed = false;
    if (newg && a.group && newg !== a.group) {
      const old = a.group;
      a.group = newg; changed = true;
      await ensureGroup(ctx, newg);
      for (const uid of addrUsers(st, aid)) {
        await ctx.put(uid, `addr:${aid}`, `🔀 <b>Будинок перевели в іншу чергу</b>\n🏠 ${esc(addrLabel(a))}\n${showGroup(old)} → <b>${showGroup(newg)}</b>\n\n${scheduleBlock(st, newg, today())}`);
      }
    } else if (newg && newg !== a.group) { a.group = newg; changed = true; }
    const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
    const prev = a.home || "";
    if (sig !== prev) {
      const wasEm = !!prev && isUnscheduled(prev.split("|")[0]);
      const isEm = !!sig && isUnscheduled(info.subType);
      const where = `📍 ${esc(addrLabel(a))}` + (a.group ? `\n🔢 Черга: <b>${showGroup(a.group)}</b>` : "");
      let text = "";
      if (isEm) {
        text = `⚠️ <b>${wasEm ? "Аварійне відключення: нові дані" : "Аварійне відключення"}</b>\n\n${where}\n\n` +
          (info.start ? `🕒 Початок: <b>${esc(dtekTime(info.start))}</b>\n` : "") +
          (info.end ? `🔌 Орієнтовне відновлення: <b>${esc(dtekTime(info.end))}</b>\n` : "") +
          `\nℹ️ Причина: ${esc(info.subType)}`;
      } else if (wasEm) {
        // запись про аварию пропала или ДТЕК заменил её обычной «за графіком»
        const [, ps, pe] = prev.split("|");
        if (expired(pe)) {
          text = emGoneText(where, pe);
          a.gone = { near: false, end: pe, houses: [], at: now() };
        } else {
          const lasted = dtekMs(ps) ? ` · тривало ${fmtDur(Math.max(1, (now() - dtekMs(ps)!) / 60000))}` : "";
          text = `✅ <b>Аварійне відключення скасовано</b>\n\n${where}\n\n` +
            `ДТЕК більше не показує аварійний запис${lasted}.` + (sig ? "\nДалі — за звичайним графіком." : "");
        }
      }
      if (isEm) delete a.gone;
      if (text) for (const uid of addrUsers(st, aid)) await ctx.put(uid, `addr:${aid}`, text);
      a.home = sig; changed = true;
    }
    // авария у соседей, когда по своему дому записи нет
    const near = homeUnscheduled(a) ? "" : nearSig(street, a);
    const prevNear = a.near || "";
    if (near !== prevNear) {
      if (nearCore(near) !== nearCore(prevNear) && !homeUnscheduled(a)) {
        const where = `📍 ${esc(addrLabel(a))}` + (a.group ? `\n🔢 Черга: <b>${showGroup(a.group)}</b>` : "");
        let text = "";
        if (near) {
          const [sub, start, end] = near.split("|");
          text = `⚠️ <b>${prevNear ? "Аварія поруч: нові дані" : "Аварія поруч з вами"}</b>\n\n${where}\n\n` +
            `ДТЕК показує аварійне відключення для сусідніх будинків: <b>${esc(housesList(nearHouses(near)))}</b>.\n` +
            `Для вашого будинку окремого запису немає, але лінія, найімовірніше, спільна — якщо світла нема, це воно.\n\n` +
            (start ? `🕒 Початок: <b>${esc(dtekTime(start))}</b>\n` : "") +
            (end ? `🔌 Орієнтовне відновлення: <b>${esc(dtekTime(end))}</b>\n` : "") +
            `\nℹ️ Причина: ${esc(sub)}`;
        } else {
          const [, ps, pe] = prevNear.split("|");
          if (expired(pe)) {
            text = emGoneText(where, pe, nearHouses(prevNear));
            a.gone = { near: true, end: pe, houses: nearHouses(prevNear), at: now() };
          } else {
            const lasted = dtekMs(ps) ? ` · тривала ${fmtDur(Math.max(1, (now() - dtekMs(ps)!) / 60000))}` : "";
            text = `✅ <b>Аварію поруч скасовано</b>\n\n${where}\n\n` +
              `ДТЕК більше не показує аварійних записів у сусідніх будинках${lasted}.`;
          }
        }
        for (const uid of addrUsers(st, aid)) await ctx.put(uid, `addr:${aid}`, text);
      }
      if (near) { a.near = near; delete a.gone; } else delete a.near;
      changed = true;
    }
    if (changed) await ctx.saveAddr(aid);
  }
  await refreshArea(ctx, fetched, failedCities);
  const gone = Object.keys(st.addrs).filter((k) => !used.has(k));
  if (gone.length) { await ctx.store.hdel("addrs", ...gone); gone.forEach((k) => delete st.addrs[k]); }
}

/**
 * «Аварії в районі»: аварии на всех улицах, которые бот и так проверяет (улицы адресов подписчиков).
 * Тем, у кого очередь без адреса, — предупреждение, если авария у домов этой же очереди в их населённом пункте.
 */
async function refreshArea(ctx: Ctx, fetched: Map<string, Record<string, any>>, failed = new Set<string>()) {
  const st = ctx.st, td = today();
  const byCity: Record<string, AreaItem[]> = {};
  for (const [key, houses] of fetched) {
    const [city, street] = key.split("|");
    if (failed.has(city)) continue;
    byCity[city] ||= [];
    const items = new Map<string, AreaItem>();
    for (const [h, rec] of Object.entries(houses || {})) {
      const info = houseInfo(rec);
      if (!info.subType || !isUnscheduled(info.subType)) continue;
      const k = [info.subType, info.start, info.end].join("|");
      const it = items.get(k) || { street, houses: [], sub: info.subType, start: info.start, end: info.end, groups: [] };
      it.houses.push(h);
      for (const g of info.groups) if (!it.groups.includes(g)) it.groups.push(g);
      items.set(k, it);
    }
    for (const it of items.values()) {
      it.houses.sort((x, y) => (houseNo(x) ?? 1e9) - (houseNo(y) ?? 1e9) || x.localeCompare(y));
      byCity[city].push(it);
    }
  }
  const upd: Record<string, string> = {}, del: string[] = [];
  for (const [city, items] of Object.entries(byCity)) {
    const v = JSON.stringify(items);
    if (st.area[`c:${city}`] !== v) upd[`c:${city}`] = v;
  }
  for (const k of Object.keys(st.area)) if (k.startsWith("c:") && !(k.slice(2) in byCity) && !failed.has(k.slice(2))) del.push(k);
  Object.assign(st.area, upd);
  for (const k of del) delete st.area[k];
  // предупреждения для очередей без адреса
  const seen = new Set<string>();
  for (const uid of Object.keys(st.users)) {
    for (const [g, info] of Object.entries(userGroups(st, uid))) {
      if (info.addrs.length) continue;
      const key = `u:${uid}:${g}`;
      seen.add(key);
      const { same } = areaFor(st, uid, g);
      const sig = same.map((x) => `${x.city}|${x.it.street}|${x.it.sub}|${x.it.start}|${x.it.end}`).sort().join(";");
      const prev = st.area[key] || "";
      if (sig === prev) continue; // подпись без списка домов: новые дома в той же записи — та же авария
      let text = "";
      if (sig) {
        text = `⚠️ <b>Аварія поруч у черзі ${showGroup(g)}</b>\n\n` +
          "ДТЕК показує аварійне відключення для будинків твоєї черги неподалік:\n" +
          mergeStreets(same).slice(0, 5).map((x) => `• ${areaPlace(x.city, x.it, td)}`).join("\n") +
          "\n\nЯкщо світла нема — можливо, через це. Точно за твоїм будинком скажу, якщо додаси адресу.";
      } else if (prev) {
        text = `✅ <b>Аварію поруч у черзі ${showGroup(g)} скасовано</b>\n\nДТЕК більше не показує її на вулицях неподалік.`;
      }
      if (text) await ctx.put(uid, `area:${g}`, text);
      if (sig) { st.area[key] = sig; upd[key] = sig; } else if (prev) { delete st.area[key]; del.push(key); }
    }
  }
  for (const k of Object.keys(st.area)) if (k.startsWith("u:") && !seen.has(k)) { delete st.area[k]; del.push(k); }
  if (Object.keys(upd).length) await ctx.store.hset("area", upd);
  if (del.length) await ctx.store.hdel("area", ...del);
}

/** «11.12.2026 11:52» → «о 11:52» (сегодня) или «10.12 о 23:45». */
const updWhen = (upd: string, td: string) => upd.replace(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}:\d{2})$/, (m, d, mo, y, hm) =>
  `${y}-${mo}-${d}` === td ? `о ${hm}` : `${d}.${mo} о ${hm}`);

async function refreshSchedules(ctx: Ctx) {
  const st = ctx.st, fact = ctx.dtek.fact, td = today();
  const upd = String(fact.update || "").trim();
  // «11.12.2026 11:52» → «о 11:52» (сегодня) или как есть
  const updLine = upd ? `\n<i>ДТЕК оновив ${esc(updWhen(upd, td))}</i>` : "";
  const groups = usedGroups(st);
  for (const g of [...groups].sort()) {
    const fresh = groupDays(fact, g, td);
    if (!st.gsched[g]) {
      st.gsched[g] = fresh;
      await ctx.saveGroup(g);
      for (const [uid, info] of Object.entries(subscribers(st, g))) {
        const photos = await cardsFor(st, uid, now(), g);
        await ctx.put(uid, `sched:${g}`, `📬 <b>Графік черги ${showGroup(g)}</b>\n${groupLine(g, info.labels)}\n\n` +
          `${scheduleBlock(st, g, td, !photos.length)}${photos.length ? "" : `\n${LEGEND}`}`, { photos });
      }
      continue;
    }
    const sched = st.gsched[g];
    let dirty = false;
    for (const d of Object.keys(fresh).sort()) {
      const old = sched[d], slots = fresh[d];
      sched[d] = slots;
      if (old === slots) continue;
      dirty = true;
      const when = relDay(d, td); // «сьогодні» / «завтра» / «пн 14.12»
      const head = old == null
        ? `📬 <b>Вийшов графік на ${when === "завтра" ? "завтра" : when}</b>`
        : `🔄 <b>ДТЕК змінив графік на ${when}</b>`;
      // что именно поменялось — первым делом
      let what = "";
      if (old != null) {
        const ch = diffDay(old, slots);
        const was = offMinutes(old), now_ = offMinutes(slots);
        what = (ch.length ? ch.join("\n") : "✏️ Змінилися лише години «можливо»") +
          (was !== now_ ? `\n⏱ Без світла: було ${was ? fmtDur(was) : "0"} → стало <b>${now_ ? fmtDur(now_) : "0"}</b>` : "") + "\n\n";
      }
      for (const [uid, info] of Object.entries(subscribers(st, g))) {
        const photos = await cardsFor(st, uid, now(), g);
        const body = old != null
          ? `${what}<b>Тепер:</b>\n${photos.length ? "" : bar(slots) + "\n"}${dayQuote(slots)}`
          : dayBlock(slots, d, td, !photos.length);
        await ctx.put(uid, `sched:${g}`, `${head}\n${groupLine(g, info.labels)}\n\n${body}${updLine}`, { photos });
      }
    }
    for (const d of Object.keys(sched)) if (diffDays(d, td) < -1) { delete sched[d]; dirty = true; }
    if (dirty) await ctx.saveGroup(g);
  }
  const stale = Object.keys(st.gsched).filter((g) => !groups.has(g));
  if (stale.length) { await ctx.store.hdel("gsched", ...stale); stale.forEach((g) => delete st.gsched[g]); }
}

async function retryPending(ctx: Ctx) {
  for (const [uid, texts] of Object.entries(ctx.st.pending)) {
    await ctx.store.hdel("pending", uid);
    delete ctx.st.pending[uid];
    if (!ctx.st.users[uid]) continue;
    for (const text of texts) await addSubscription(ctx, uid, text, true);
  }
}

// ================================================================ события по времени

function morningDue(u: User, uid: string, t: number, sent: Record<string, string>): number | null {
  if (!prefs(u).morning || !u.subs?.length) return null;
  const [hh, mm] = MORNING_TIME.split(":").map(Number);
  if (!Number.isFinite(hh)) return null;
  const due = localToMs(today(t), hh, mm || 0);
  if (sent[`${uid}|morning|${today(t)}`] || t > due + 3 * 3600e3) return null;
  if (u.joined && u.joined > due) return null; // подписался позже — с завтра
  return due;
}

type Ev = { due: number; kind: "rem" | "on" | "morning"; uid: string; g?: string; key: string; run: (withBar: boolean) => Promise<string> };

function pendingEvents(ctx: Ctx, t: number): Ev[] {
  const st = ctx.st, ev: Ev[] = [];
  for (const [g, sched] of Object.entries(st.gsched)) {
    const subs = subscribers(st, g);
    if (!Object.keys(subs).length) continue;
    const tl = timeline(sched), horizon = horizonOf(sched);
    tl.forEach((iv, idx) => {
      if (iv.k !== "0") return;
      for (const [uid, info] of Object.entries(subs)) {
        const p = prefs(st.users[uid]);
        const line = groupLine(g, info.labels);
        const kr = `${uid}|${g}|rem|${iv.s}`;
        if (iv.s > info.since && iv.e > t && !st.sent[kr]) {
          ev.push({ due: iv.s - p.lead * 60000, kind: "rem", uid, g, key: kr, run: async () => reminderText(line, iv.s, iv.e, now()) });
        }
        const ko = `${uid}|${g}|on|${iv.e}`;
        if (p.on && iv.e > info.since && iv.e >= t - ON_GRACE_MIN * 60000 && iv.e < horizon && !st.sent[ko]) {
          ev.push({ due: iv.e, kind: "on", uid, g, key: ko, run: async () => powerOnText(st, line, iv, tl, idx, info.addrs, now()) });
        }
      }
    });
  }
  for (const [uid, u] of Object.entries(st.users)) {
    const due = morningDue(u, uid, t, st.sent);
    if (due != null) ev.push({ due, kind: "morning", uid, key: `${uid}|morning|${today(t)}`, run: (withBar) => morningText(ctx, uid, now(), withBar) });
  }
  return ev.sort((a, b) => a.due - b.due);
}

async function sendDue(ctx: Ctx, t: number) {
  const ahead = LOOKAHEAD_MIN * 60000;
  for (const e of pendingEvents(ctx, t)) {
    const isDue = e.kind === "on" ? e.due <= t : e.due <= t + ahead;
    if (!isDue) continue;
    if (!(await ctx.store.hsetnx("sent", e.key, String(t)))) continue; // уже отправил другой запуск
    ctx.st.sent[e.key] = String(t);
    const quiet = e.kind !== "morning" && prefs(ctx.st.users[e.uid]).quiet;
    const mm = e.kind === "morning" ? await morningMsg(ctx, e.uid, now()) : null;
    const slot = e.kind === "morning" ? "morning" : `power:${e.g}`;
    const ok = await ctx.put(e.uid, slot, mm ? mm.text : await e.run(true), { quiet, photos: mm?.photos });
    if (!ok) { await ctx.store.hdel("sent", e.key); delete ctx.st.sent[e.key]; }
  }
  const cutoff = t - 2 * 86400e3;
  const old = Object.keys(ctx.st.sent).filter((k) => {
    const last = k.split("|").pop()!;
    const ts = /^\d{4}-\d\d-\d\d$/.test(last) ? localToMs(last) : Number(last);
    return Number.isFinite(ts) && ts < cutoff;
  });
  if (old.length) await ctx.store.hdel("sent", ...old);
}

/** Сходить на сайт ДТЕК и обновить всё: график очередей, аварии по адресам, отложенные адреса. */
async function refreshFromSite(ctx: Ctx, t: number): Promise<boolean> {
  const st = ctx.st, store = ctx.store;
  if (await ctx.dtek.ready()) {
    const fail = Number(st.meta.fail || 0);
    if (fail >= FAIL_ALERT_AFTER) await ctx.owner("✅ Знову отримую графік ДТЕК.");
    const meta = { fail: "0", fact_at: String(t), last_update: String(ctx.dtek.fact.update || ""), last_source: ctx.dtek.name };
    Object.assign(st.meta, meta);
    await store.hset("meta", meta);
    if ("fact" in st.meta) { await store.hdel("meta", "fact"); delete st.meta.fact; } // старый формат: весь график целиком
    // Всё, что нужно с сайта, берём сразу и закрываем браузер: картинки и рассылка — уже без него (экономия процессора)
    await prefetchHouses(ctx);
    if ((await ctx.dtek.streetsAge()) > 86400e3) {
      try { await ctx.dtek.streets(true); } catch (e: any) { console.log("справочник улиц:", String(e?.message || e)); }
    }
    await ctx.dtek.close();
    await refreshAddresses(ctx);
    await refreshSchedules(ctx);
    await retryPending(ctx);
    return true;
  }
  const fail = Number(st.meta.fail || 0) + 1;
  st.meta.fail = String(fail);
  await store.hset("meta", { fail: String(fail), last_err: ctx.dtek.err.slice(0, 500) });
  if (fail === FAIL_ALERT_AFTER) {
    await ctx.owner(`⚠️ <b>Не вдається отримати графік із сайту ДТЕК</b> (вже ${fail} перевірок поспіль).\n` +
      "Нагадування йдуть за останнім відомим графіком. Перевір вручну: dtek-oem.com.ua/ua/shutdowns\n" +
      `<i>${esc(ctx.dtek.err).slice(0, 300)}</i>`);
  }
  return false;
}

/** В ближайшие 20 минут у какой-то очереди подписчиков включение или отключение — свежий график нужен сейчас. */
function soonSwitch(st: State, t: number): boolean {
  for (const g of usedGroups(st)) {
    for (const x of timeline(st.gsched[g] || {})) {
      if ((x.s > t && x.s - t <= 20 * 60000) || (x.e > t && x.e - t <= 20 * 60000)) return true;
    }
  }
  return false;
}

/** Режим расхода сменился — сказать владельцу (один раз на смену). */
/**
 * Режим расхода сменился — запомнить. Владельцу пишем только о «суворому» режиме и не чаще раза в день
 * (обычные переходы между частотами видны в /admin — сообщения о них только мешали).
 */
async function cpuModeChanged(ctx: Ctx, cpu: CpuInfo) {
  const prev = (ctx.st.meta.cpu_mode || "roomy") as CpuMode;
  if (prev === cpu.mode) return;
  ctx.st.meta.cpu_mode = cpu.mode;
  const upd: Record<string, string> = { cpu_mode: cpu.mode };
  const td = today();
  if (cpu.mode === "strict" && ctx.st.meta.owner && ctx.st.meta.cpu_note !== td) {
    upd.cpu_note = ctx.st.meta.cpu_note = td;
    await ctx.put(ctx.st.meta.owner, "cpu", `⚙️ <b>Ліміти Vercel:</b> бот витрачає забагато процесора ` +
      `(сьогодні ${fmtCpu(cpu.todayMs)} з норми ${fmtCpu(cpu.dayBudgetMs)}), тож до кінця дня перевіряє сайт ДТЕК раз на 2 години. ` +
      "Нагадування й кнопка перевірки працюють як завжди. Подробиці — /admin.", { quiet: true });
  }
  await ctx.store.hset("meta", upd);
}
const fmtCpu = (ms: number) => ms >= 3600e3 ? `${(ms / 3600e3).toFixed(1)} год` : ms >= 60000 ? `${(ms / 60000).toFixed(1)} хв` : `${Math.round(ms / 1000)} с`;

/** Дома всех улиц подписчиков — одним заходом, пока браузер открыт. Ошибки запоминаем, чтобы не открывать его снова. */
async function prefetchHouses(ctx: Ctx) {
  const used = new Set(Object.values(ctx.st.users).flatMap((u) => (u.subs || []).filter((s) => s.addr).map((s) => s.addr!)));
  const streets = new Map<string, [string, string]>();
  for (const aid of used) { const a = ctx.st.addrs[aid]; if (a) streets.set(`${a.city}|${a.street}`, [a.city, a.street]); }
  for (const [key, [city, street]] of [...streets.entries()].sort()) {
    try { await ctx.dtek.houses(city, street, true); } catch (e: any) { ctx.houseErr.set(key, String(e?.message || e)); }
  }
}

/** Кнопка «🔍 Нема світла? Перевірити ДТЕК»: сразу на сайт — не поменялся ли график, нет ли аварии по адресу. */
async function checkNow(ctx: Ctx, uid: string) {
  await ctx.put(uid, "temp", "🔍 Дивлюся на сайті ДТЕК… Це займає 10–20 секунд.");
  // плановая проверка может идти прямо сейчас — подождать её (она и так всё обновит)
  let locked = false;
  for (let i = 0; i < 16 && !(locked = await ctx.store.lock("tick", 240)); i++) await new Promise((r) => setTimeout(r, 1500));
  if (!locked) {
    await ctx.put(uid, "screen", "⏳ Саме йде перевірка сайту ДТЕК — натисни ще раз за хвилину.");
    return void (await ctx.clear(uid, "temp"));
  }
  const before: Record<string, string> = {};
  let ok = true;
  try {
    Object.assign(ctx.st, await loadState(ctx.store)); // после ожидания — свежие данные из базы
    const t = now();
    for (const g of Object.keys(userGroups(ctx.st, uid))) before[g] = JSON.stringify(ctx.st.gsched[g] || {});
    const fresh = cpuInfo(ctx.st.usage, t, ctx.st.meta.cpu_mode as CpuMode | undefined).mode === "strict" ? 10 : 2; // при перерасходе лимита — не чаще раза в 10 минут
    const recent = !!ctx.st.meta.fact_at && t - Number(ctx.st.meta.fact_at) < fresh * 60000; // только что смотрели — не дёргаем сайт
    // сайт блокирует бота, и последняя попытка была только что — не ждём ещё раз, отвечаем по последнему графику
    const blocked = Number(ctx.st.meta.fail || 0) > 0 && t - Number(ctx.st.meta.last_tick || 0) < 5 * 60000;
    if (blocked) ok = false;
    else if (!recent) ok = await refreshFromSite(ctx, t);
    await ctx.store.hset("meta", { last_tick: String(t) });
  } finally {
    await ctx.store.unlock("tick");
  }
  const st = ctx.st, t = now(), td = today(t);
  const ug = Object.entries(userGroups(st, uid));
  const lines = [`🔍 <b>Перевірив сайт ДТЕК</b> · ${hhmm(t)}`];
  if (!ok) {
    const since = st.meta.fact_at ? `${relDay(today(+st.meta.fact_at), td) === "сьогодні" ? "" : relDay(today(+st.meta.fact_at), td) + " "}о ${hhmm(+st.meta.fact_at)}` : "";
    lines.push(`😕 Сайт ДТЕК зараз не пускає бота. Показую графік з останньої вдалої перевірки${since ? ` (${since})` : ""} — ` +
      "якщо ДТЕК його змінив, я цього поки не бачу.");
  } else if (ug.some(([g]) => before[g] !== JSON.stringify(st.gsched[g] || {}))) {
    lines.push("🔄 <b>Графік змінився</b> — що саме, написав вище ☝️");
  } else {
    lines.push("✅ Графік не змінився" + (st.meta.last_update ? ` · ДТЕК оновлював його ${esc(updWhen(st.meta.last_update, td))}` : ""));
  }
  for (const [g, info] of ug) {
    lines.push("", groupLine(g, info.labels));
    const cur = currentOff(st, g, t);
    lines.push(cur ? `🔴 За графіком зараз відключення до <b>${fmtEnd(cur.e, td)}</b> — світла й не має бути`
      : "🟢 За графіком світло зараз <b>має бути</b>");
    const ems = emLines(st, info.addrs);
    const em = ems.length > 0;
    lines.push(...ems);
    if (info.addrs.length && !em) {
      lines.push("✅ Аварій за адресою і поруч ДТЕК зараз не показує");
      if (!cur) lines.push(...info.addrs.map((aid) => goneLine(st.addrs[aid])).filter(Boolean));
    }
    if (!info.addrs.length) lines.push(...areaLines(st, uid, g, t));
    if (!cur && !em) {
      lines.push("<i>Якщо світла все одно немає — найімовірніше, аварія, яку ДТЕК ще не вніс на сайт. " +
        "Я перевіряю сайт кожні 15 хвилин і напишу, щойно вона з'явиться.</i>");
    }
  }
  if (!ug.some(([, info]) => info.addrs.length)) lines.push("", "<i>Аварії ДТЕК показує за адресою — додай адресу будинку, а не лише чергу.</i>");
  await ctx.put(uid, "screen", lines.join("\n"), { markup: inline([[{ text: "🔄 Перевірити ще раз", data: "check" }]]) });
  await ctx.clear(uid, "temp");
}

// ================================================================ точки входа

/** Периодическая проверка: график ДТЭК, адреса, напоминания, «свет включили», утренняя сводка. */
export async function tick(opts: { force?: boolean; morningNow?: boolean; store?: Store } = {}) {
  const store = opts.store || getStore();
  if (!(await store.lock("tick", 240))) return { ok: true, skipped: "вже йде інша перевірка" };
  const st = await loadState(store);
  const ctx = new Ctx(store, st);
  const t = now();
  const report: Record<string, any> = { users: Object.keys(st.users).length };
  try {
    await store.hset("meta", { last_tick: String(t) });
    // Как часто ходить на сайт — по расходу процессора (бесплатный лимит Vercel) и по тому, скоро ли включение/отключение
    const cpu = cpuInfo(st.usage, t, st.meta.cpu_mode as CpuMode | undefined);
    report.cpu = cpu.mode;
    await cpuModeChanged(ctx, cpu);
    const { gap, events } = siteGap(cpu.mode, parts(t).h < 6);
    const age = st.meta.fact_at ? t - Number(st.meta.fact_at) : Infinity;
    const stale = age >= Math.max(gap, REFRESH_MIN) * 60000 || (events && age >= 10 * 60000 && soonSwitch(st, t));
    if ((Object.keys(st.users).length && stale) || opts.force) {
      if (await refreshFromSite(ctx, t)) report.source = ctx.dtek.name;
      else report.error = ctx.dtek.err;
    }
    if (opts.morningNow) {
      for (const [uid, u] of Object.entries(st.users)) if (u.subs?.length) {
        const mm = await morningMsg(ctx, uid, t);
        await ctx.put(uid, "morning", mm.text, { photos: mm.photos });
      }
    }
    // интерфейс обновился (язык, кнопки) — один раз прислать всем новую клавиатуру
    if (st.meta.ui !== UI_VERSION) {
      for (const [uid, u] of Object.entries(st.users)) if (u.subs?.length) {
        await ctx.put(uid, "kb", UI_NEWS, { markup: MAIN_KB, quiet: true });
      }
      st.meta.ui = UI_VERSION;
      await store.hset("meta", { ui: UI_VERSION });
    }
    await sendDue(ctx, t);
    const cities = [...new Set(Object.keys(st.users).filter((uid) => st.users[uid].subs?.length).map((uid) => userCity(st, uid)))];
    for (const c of cities) await warmWeather(store, c, today(t));
    report.groups = [...usedGroups(st)].map(showGroup);
    report.sent = ctx.log.length;
    const old = oldUsageFields(st.usage, t);
    if (old.length) await store.hdel("usage", ...old);
  } finally {
    await ctx.dtek.close();
    await recordUsage(store, t);
    await store.unlock("tick");
  }
  return { ok: true, ...report };
}

/** Обновление из Telegram (вебхук). Если давно не было проверки — заодно проверяет график. */
export async function handleWebhook(update: any, store: Store = getStore()) {
  const t0 = Date.now();
  const chat = update?.message?.chat;
  const typing = chat?.type === "private" ? tgSoft("sendChatAction", { chat_id: chat.id, action: "typing" }).catch(() => {}) : null;
  if (["/today", "/tomorrow", "/morning", "/weather"].includes(intent(String(update?.message?.text || "")))) void prewarmCard();
  const st = await loadState(store);
  const dbMs = Date.now() - t0;
  const ctx = new Ctx(store, st);
  try {
    if (update?.callback_query) await handleCallback(ctx, update.callback_query);
    else if (update?.message) await handleMessage(ctx, update.message);
    await ctx.flushIncoming();
    await sendDue(ctx, now()); // дубликатов не будет: каждое событие «застолблено» в базе
  } finally {
    await ctx.dtek.close();
    await recordUsage(store, now());
  }
  await typing;
  console.log(`ответ за ${Date.now() - t0} мс (база ${dbMs} мс)`);
  const last = Number(st.meta.last_tick || 0);
  if (now() - last > 20 * 60000) await tick({ store }); // запасной вариант, если расписание Vercel не сработало
  return ctx.log.length;
}

export function checkSecret(req: Request): boolean {
  const secret = CRON_SECRET();
  if (!secret) return false;
  const auth = req.headers.get("authorization") || "";
  const key = new URL(req.url).searchParams.get("key") || "";
  return auth === `Bearer ${secret}` || key === secret;
}

/** secret_token для вебхука Telegram (разрешены только A-Z a-z 0-9 _ -) — производный от CRON_SECRET. */
export const webhookSecret = () => createHash("sha256").update("telegram:" + CRON_SECRET()).digest("hex").slice(0, 48);

export const BOT_COMMANDS = [
  { command: "today", description: "💡 Графік на сьогодні" },
  { command: "tomorrow", description: "📅 Графік на завтра" },
  { command: "status", description: "📊 Що зараз зі світлом" },
  { command: "check", description: "🔍 Нема світла? Перевірити сайт ДТЕК зараз" },
  { command: "weather", description: "🌤 Погода на сьогодні" },
  { command: "my", description: "🏠 Мої адреси" },
  { command: "settings", description: "⚙️ Налаштування сповіщень" },
  { command: "morning", description: "☀️ Ранкове зведення зараз" },
  { command: "stop", description: "Відписатися від усього" },
];
/** Версия интерфейса: сменилась — всем подписчикам один раз уходит новая клавиатура. */
const UI_VERSION = "uk2";
const UI_NEWS = "🆕 Внизу нова кнопка <b>«🔍 Нема світла? Перевірити ДТЕК»</b>: натиснеш — я одразу гляну на сайт ДТЕК, " +
  "чи не змінився графік і чи немає аварії за твоєю адресою.";

/** Имя бота в Telegram (вверху чата и в списке чатов). Ник (@…) меняется только в @BotFather. */
export const BOT_NAME = "Є світло? 💡";

export const BOT_DESCRIPTION =
  "💡 Графіки відключень світла ДТЕК Одеські електромережі.\n\n" +
  "Надішли адресу або геолокацію — і я:\n⏰ попереджатиму перед відключенням\n💡 писатиму, коли увімкнуть світло\n" +
  "📬 надсилатиму графік на завтра та його зміни\n⚠️ повідомлятиму про аварійні відключення\n☀️ щоранку — світло й погода на день";
export const BOT_SHORT_DESCRIPTION = "Графіки відключень ДТЕК Одеса: нагадування, «світло увімкнули», погода.";

export { HELP };
