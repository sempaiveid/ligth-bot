import { createHash } from "crypto";
import {
  CRON_SECRET, FAIL_ALERT_AFTER, LEAD_MIN, LOOKAHEAD_MIN, MAX_SUBS, MORNING_ON, MORNING_TIME, NOTIFY_ON,
  ON_GRACE_MIN, REFRESH_MIN, DEFAULT_CITY,
} from "./config";
import { AddressError, addrId, addrLabel, houseInfo, parseUserText, resolveText, type HouseInfo, type Resolved } from "./address";
import { resolveGeo, reverseGeocode } from "./geo";
import { Dtek, SourceError } from "./dtek";
import {
  bar, dayTitle, fmtDay, fmtDur, fmtEnd, groupDays, horizonOf, intervals, isUnscheduled, LEGEND, relDay, Sched, shortDay,
  showGroup, tIdx, timeline,
} from "./schedule";
import { getStore, type Store } from "./store";
import { CAPTION_MAX, deleteMsgs, makeSender, tgSoft, visibleLen, type Sender, type SendOpts } from "./telegram";
import { addDays, diffDays, hhmm, localToMs, now, parts, today } from "./time";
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
type Addr = Resolved & { group: string | null; home: string };
type State = {
  users: Record<string, User>; addrs: Record<string, Addr>; gsched: Record<string, Sched>;
  meta: Record<string, string>; sent: Record<string, string>; pending: Record<string, string[]>;
  msgs: Record<string, Record<string, number[]>>; // uid → слот → id сообщений бота (чтобы убирать старые)
};

const parseAll = <T>(h: Record<string, string>): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(h || {})) {
    try { out[k] = JSON.parse(v); } catch { /* битая запись */ }
  }
  return out;
};

async function loadState(store: Store): Promise<State> {
  const all = await store.hgetallMany(["users", "addrs", "gsched", "meta", "sent", "pending", "msgs"]);
  const { users, addrs, gsched, meta, sent, pending, msgs } = all;
  return {
    users: parseAll<User>(users), addrs: parseAll<Addr>(addrs), gsched: parseAll<Sched>(gsched),
    meta: meta || {}, sent: sent || {}, pending: parseAll<string[]>(pending), msgs: parseAll<Record<string, number[]>>(msgs),
  };
}

class Ctx {
  prompted = new Set<string>();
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
  owner = async (text: string) => { if (this.st.meta.owner) await this.send(this.st.meta.owner, text); };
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
  s.addr && st.addrs[s.addr] ? addrLabel(st.addrs[s.addr]) : `очередь ${showGroup(s.group || "?")}`;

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
  labels.length ? `🏠 ${esc(labels.join("; "))} · очередь <b>${showGroup(g)}</b>` : `🔌 Очередь <b>${showGroup(g)}</b>`;
function userCity(st: State, uid: string): string {
  for (const s of st.users[uid]?.subs || []) if (s.addr && st.addrs[s.addr]) return st.addrs[s.addr].city;
  return DEFAULT_CITY;
}
const personName = (c: any) =>
  ([c.first_name, c.last_name].filter(Boolean).join(" ") || "без имени") + (c.username ? ` (@${c.username})` : "");
const homeUnscheduled = (a?: Addr) => !!a?.home && isUnscheduled(a.home.split("|")[0]);
const inWords = (ms: number) => (ms < 60000 ? "меньше минуты" : fmtDur(ms / 60000));

// ================================================================ кнопки

const BTN = { today: "💡 Сегодня", tomorrow: "📅 Завтра", now: "📊 Сейчас", weather: "🌤 Погода", my: "🏠 Мои адреса", settings: "⚙️ Настройки",
  loc: "📍 Найти по геолокации", pick: "🔢 Выбрать очередь", cancel: "↩️ Отмена" };
/** Клавиатура выбора дома: геолокация (только с телефона), очередь, отмена. */
const chooseKb = (cancel: boolean) => ({
  keyboard: [[{ text: BTN.loc, request_location: true }], [{ text: BTN.pick }], ...(cancel ? [[{ text: BTN.cancel }]] : [])],
  resize_keyboard: true, is_persistent: true, input_field_placeholder: "Или адрес: Лиманка, Перлинна, 1а",
});
/** Сейчас внизу клавиатура выбора дома (нет адресов, «➕ Добавить» или «✏️ Сменить»). */
const choosing = (u?: User) => !u?.subs?.length || !!u?.replace || !!u?.adding;
const MAIN_KB = {
  keyboard: [[{ text: BTN.today }, { text: BTN.tomorrow }], [{ text: BTN.now }, { text: BTN.weather }],
    [{ text: BTN.my }, { text: BTN.settings }]],
  resize_keyboard: true, is_persistent: true, input_field_placeholder: "Адрес или очередь, например 5.1",
};
const inline = (rows: { text: string; data: string }[][]) =>
  ({ inline_keyboard: rows.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) });
const dayKb = (sel: 0 | 1) => inline([[
  { text: sel === 0 ? "• Сегодня •" : "Сегодня", data: "day:0" },
  { text: sel === 1 ? "• Завтра •" : "Завтра", data: "day:1" },
]]);
const QUEUES = ["1.1", "1.2", "2.1", "2.2", "3.1", "3.2", "4.1", "4.2", "5.1", "5.2", "6.1", "6.2"];
const queueKb = () => inline([0, 1, 2].map((r) => QUEUES.slice(r * 4, r * 4 + 4).map((q) => ({ text: q, data: `q:${q}` }))));
const startKb = () => inline([[{ text: "🔢 Выбрать очередь", data: "pick" }]]);

function myKb(st: State, uid: string) {
  const subs = st.users[uid]?.subs || [];
  const rows = subs.map((s) => [
    { text: `✏️ ${subLabel(st, s)}`.slice(0, 60), data: `chg:${subKey(s)}` },
    { text: "✖️", data: `del:${subKey(s)}` },
  ]);
  if (subs.length < MAX_SUBS) rows.push([{ text: "➕ Добавить адрес или очередь", data: "add" }]);
  return inline(rows);
}
function settingsKb(u: User) {
  const p = prefs(u), yes = (b: boolean) => (b ? "✅" : "▫️");
  const rows = [[{ text: `⏰ Предупреждать за ${fmtDur(p.lead)}`, data: "set:lead" }]];
  if (MORNING_ON) rows.push([{ text: `${yes(p.morning)} Утренняя сводка ${MORNING_TIME}`, data: "set:morning" }]);
  if (NOTIFY_ON) rows.push([{ text: `${yes(p.on)} «Свет включили»`, data: "set:on" }]);
  rows.push([{ text: `${yes(p.quiet)} Ночью без звука (23–7)`, data: "set:quiet" }]);
  return inline(rows);
}

// ================================================================ тексты

const featuresText = () =>
  "Что я делаю:\n" +
  "⏰ предупреждаю перед отключением\n" +
  (NOTIFY_ON ? "💡 пишу, когда по графику включают свет\n" : "") +
  "🔄 сообщаю, когда ДТЭК меняет график, и присылаю график на завтра\n" +
  "⚡ предупреждаю о внеплановых отключениях по адресу" +
  (MORNING_ON ? `\n☀️ около ${MORNING_TIME} — сводка: свет и погода на день` : "");

/** Как указать дом. geo — внизу есть кнопка геолокации. */
const howTo = (geo: boolean) => "Как найти твой дом:\n" +
  (geo ? `📍 <b>Геолокация</b> — кнопка «${BTN.loc}» внизу, адрес найду сам\n` : "") +
  "🏠 <b>Адрес</b> одной строкой — <i>Лиманка, Перлинна, 1а</i>\n<i>Одессу можно не писать: Дерибасівська, 5</i>\n" +
  "🔢 <b>Очередь</b> — если знаешь номер, например <i>5.1</i>";

const HELP = "<b>Как пользоваться</b>\n" +
  `Кнопки внизу: ${Object.values(BTN).join(" · ")}\n\n` +
  "Добавить адрес — просто пришли его, например «Лиманка, Перлинна, 1а», или номер очереди «5.1».\n\n" +
  "Команды: /today /tomorrow /status /weather /morning /my /settings /stop";

function myText(st: State, uid: string): string {
  const subs = st.users[uid]?.subs || [];
  if (!subs.length) return "У тебя пока нет адресов.\n\n" + howTo(true);
  return ["🏠 <b>Твои адреса и очереди</b>", "", ...subs.map((s, i) => {
    const g = subGroup(st, s);
    const tail = g && s.addr ? ` — очередь <b>${showGroup(g)}</b>` : g ? "" : " — <i>вне графика</i>";
    return `${i + 1}. ${esc(subLabel(st, s))}${tail}`;
  }), "", "<i>✏️ — сменить адрес или очередь, ✖️ — удалить. До 5 адресов.</i>"].join("\n");
}

function welcomeText(st: State, uid: string): string {
  const has = !!st.users[uid]?.subs?.length;
  return [`👋 <b>Привет! Это «${BOT_NAME}»</b>`, "Графики отключений <b>ДТЭК Одесские электросети</b>.", "",
    featuresText(), "", has ? myText(st, uid) : howTo(true)].join("\n");
}

/** «📅 Сегодня · ср 09.12» */
function dayHead(d: string, td: string): string {
  const [a, b] = dayTitle(d, td).split(", ");
  return b ? `📅 <b>${a}</b> · ${b}` : `📅 <b>${a}</b>`;
}

/** Отключения дня в рамке (цитата Telegram). */
function dayQuote(slots: string | null | undefined): string {
  if (!slots) return "<blockquote>⏳ ДТЭК ещё не опубликовал график</blockquote>";
  const ivs = intervals(slots);
  if (!ivs.length) return "<blockquote>🟢 Отключений нет — свет весь день</blockquote>";
  const off = ivs.filter(([, , k]) => k === "0").reduce((a, [s, e]) => a + (e - s), 0) * 30;
  const lines = ivs.map(([s, e, k]) => (k === "0"
    ? `🔴 <b>${tIdx(s)}–${tIdx(e)}</b> · ${fmtDur((e - s) * 30)}`
    : `🟡 ${tIdx(s)}–${tIdx(e)} · возможно`));
  if (off) lines.push(`⏱ Всего без света: <b>${fmtDur(off)}</b>`);
  return `<blockquote>${lines.join("\n")}</blockquote>`;
}

/** День: заголовок, (квадратики, если нет картинки), отключения в рамке. */
const dayBlock = (slots: string | null | undefined, d: string, td: string, withBar: boolean) =>
  [dayHead(d, td), withBar && slots ? bar(slots) : "", dayQuote(slots)].filter(Boolean).join("\n");

function scheduleBlock(st: State, g: string, t: string, withBar = true): string {
  const sched = st.gsched[g] || {};
  const days = Object.keys(sched).sort().filter((d) => diffDays(d, t) >= 0);
  return days.length ? days.map((d) => dayBlock(sched[d], d, t, withBar)).join("\n\n") : "⏳ Графика пока нет.";
}

/** «🟢 Сейчас свет есть · отключение в 21:00» / «🔴 Сейчас света нет · до 14:30, ещё 2 ч» */
function nowStatus(st: State, g: string, t: number): string {
  const td = today(t);
  const tl = timeline(st.gsched[g] || {});
  const cur = tl.find((x) => x.k === "0" && x.s <= t && t < x.e);
  if (cur) return `🔴 <b>Сейчас света нет</b> · до ${fmtEnd(cur.e, td)}, ещё ${inWords(cur.e - t)}`;
  const next = tl.find((x) => x.k === "0" && x.s > t);
  if (!next) return "🟢 <b>Сейчас свет есть</b>";
  const dd = diffDays(parts(next.s).date, td);
  const when = dd === 0 ? `в ${hhmm(next.s)}` : dd === 1 ? `завтра в ${hhmm(next.s)}` : `${relDay(parts(next.s).date, td)} в ${hhmm(next.s)}`;
  return `🟢 <b>Сейчас свет есть</b> · отключение ${when}`;
}

const currentOff = (st: State, g: string, t: number) =>
  timeline(st.gsched[g] || {}).find((x) => x.k === "0" && x.s <= t && t < x.e);

function reminderText(line: string, s: number, e: number, t: number): string {
  const ref = parts(s).date;
  const head = s - t >= 60000 ? `⏰ <b>Через ${inWords(s - t)} отключение</b>` : "🔴 <b>Сейчас по графику нет света</b>";
  return `${head}\n${line}\n\n🔴 <b>${hhmm(s)} – ${fmtEnd(e, ref)}</b> · ${fmtDur((e - s) / 60000)}\n💡 Свет по графику вернётся в <b>${fmtEnd(e, ref)}</b>`;
}

function nextLine(tl: ReturnType<typeof timeline>, after: number, t: number): string {
  const later = tl.find((x) => x.k === "0" && x.s >= after);
  if (!later) return "✨ Дальше отключений в графике нет";
  return `⏭ Следующее: <b>${relDay(parts(later.s).date, today(t))} ${hhmm(later.s)}–${fmtEnd(later.e, parts(later.s).date)}</b>` +
    (later.s > t ? ` · через ${inWords(later.s - t)}` : "");
}

function powerOnText(st: State, line: string, iv: { s: number; e: number }, tl: ReturnType<typeof timeline>, idx: number,
  addrs: string[], t: number): string {
  const { s, e } = iv;
  const lines = [`💡 <b>Свет включили</b> · ${hhmm(e)}`, line, "",
    `Без света было ${fmtDur((e - s) / 60000)} (${hhmm(s)}–${fmtEnd(e, parts(s).date)})`];
  const nxt = tl[idx + 1];
  if (nxt && nxt.k === "?" && nxt.s === e) lines.push(`🟡 Но до ${fmtEnd(nxt.e, parts(e).date)} возможно отключение`);
  lines.push(nextLine(tl, e, t));
  for (const aid of addrs) if (homeUnscheduled(st.addrs[aid])) lines.push(`⚠️ Но ДТЭК показывает по адресу: ${esc(st.addrs[aid].home.split("|")[0])}`);
  return lines.join("\n");
}

function statusText(st: State, uid: string, t: number): string {
  const ug = userGroups(st, uid);
  const lines = ["📊 <b>Что сейчас</b>"];
  for (const [g, info] of Object.entries(ug)) {
    lines.push("", groupLine(g, info.labels));
    const tl = timeline(st.gsched[g] || {});
    const cur = tl.find((x) => x.k === "0" && x.s <= t && t < x.e);
    lines.push(cur ? `🔴 <b>Света нет</b> по графику до <b>${fmtEnd(cur.e, today(t))}</b> · ещё ${inWords(cur.e - t)}`
      : "🟢 <b>Свет есть</b> по графику");
    lines.push(nextLine(tl, cur ? cur.e : t, t));
    for (const aid of info.addrs) if (homeUnscheduled(st.addrs[aid])) lines.push(`⚡ ${esc(st.addrs[aid].home.replace(/\|/g, " "))}`);
  }
  if (!Object.keys(ug).length) lines.push("", howTo(true));
  const foot: string[] = [];
  if (st.meta.fact_at) foot.push(`проверено ${hhmm(+st.meta.fact_at)}`);
  if (st.meta.last_update) foot.push(`ДТЭК обновил ${esc(st.meta.last_update)}`);
  if (foot.length) lines.push("", `<i>${foot.join(" · ")}</i>`);
  if (+st.meta.fail) lines.push(`⚠️ <i>Последние ${st.meta.fail} попыток получить график не удались</i>`);
  return lines.join("\n");
}

/** «Сегодня»/«Завтра». withBar — когда картинки нет, добавить квадратики и легенду. */
function dayText(st: State, uid: string, day: string, td: string, withBar = false): string {
  const ug = Object.entries(userGroups(st, uid));
  if (!ug.length) return "У тебя пока нет адресов.\n\n" + howTo(true);
  const t = now();
  const blocks = ug.map(([g, info]) => {
    const slots = st.gsched[g]?.[day];
    return [groupLine(g, info.labels), day === td ? nowStatus(st, g, t) : "", withBar && slots ? bar(slots) : "", dayQuote(slots)]
      .filter(Boolean).join("\n");
  });
  return [dayHead(day, td), ...blocks].join("\n\n") + (withBar ? `\n${LEGEND}` : "");
}

function settingsText(u: User): string {
  const p = prefs(u);
  return ["⚙️ <b>Настройки</b>", "Нажми на пункт, чтобы изменить.", "",
    `⏰ Предупреждаю за <b>${fmtDur(p.lead)}</b> до отключения`,
    "<i>Проверка графика идёт раз в 15 минут, поэтому напоминание может прийти чуть раньше.</i>"].join("\n");
}

const WD_FULL = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

async function morningText(ctx: Ctx, uid: string, t: number, withBar = false): Promise<string> {
  const st = ctx.st, p = parts(t), day = p.date;
  const out = [`☀️ <b>Доброе утро!</b> · ${WD_FULL[p.wd]}, ${p.d} ${MONTHS[p.m - 1]}`];
  for (const [g, info] of Object.entries(userGroups(st, uid))) {
    const slots = st.gsched[g]?.[day];
    const lines = [groupLine(g, info.labels), nowStatus(st, g, t), withBar && slots ? bar(slots) : "", dayQuote(slots)];
    for (const aid of info.addrs) if (homeUnscheduled(st.addrs[aid])) lines.push(`⚡ ${esc(st.addrs[aid].home.replace(/\|/g, " "))}`);
    out.push(lines.filter(Boolean).join("\n"));
  }
  out.push(await weatherText(ctx.store, userCity(st, uid), day, p.h));
  return out.join("\n\n");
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
  const status = cur ? { on: false, text: `Нет света · до ${fmtEnd(cur.e, td)}` }
    : { on: true, text: nextDay === 0 ? `Свет есть · до ${hhmm(next!.s)}` : nextDay === 1 ? `Свет есть · до завтра ${hhmm(next!.s)}` : "Свет есть" };
  return {
    title: `Очередь ${showGroup(g)}`,
    subtitle: info.labels.length ? short(info.labels.join("; "), 42) : undefined,
    status,
    days: [td, addDays(td, 1)].map((d) => {
      const [label, sub] = dayTitle(d, td).split(", ");
      return { label, sub, slots: st.gsched[g]?.[d] ?? null, nowMin: d === td ? p.h * 60 + p.mi : undefined };
    }),
    foot: st.meta.fact_at ? `проверено ${hhmm(+st.meta.fact_at)}` : undefined,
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
    await ctx.put(uid, "temp", `${head}⏳ На очередь ${showGroup(g)} ещё никто не подписан — беру её график с сайта ДТЭК…`);
    if (!(await ensureGroup(ctx, g))) {
      await ctx.put(uid, "kb", `${head}⏳ Сайт ДТЭК сейчас не отвечает. Подписку сохранил — график пришлю после ближайшей проверки (она раз в 15 минут).`,
        { markup: MAIN_KB });
      return void (await ctx.clear(uid, "temp", "screen"));
    }
  }
  const t = now();
  const photos = await cardsFor(ctx.st, uid, t, g);
  await ctx.put(uid, "kb", `${head}${nowStatus(ctx.st, g, t)}\n\n${scheduleBlock(ctx.st, g, td, !photos.length)}${doneTail}`,
    { markup: MAIN_KB, photos });
  await ctx.clear(uid, "temp", "screen");
}

const doneTail = "\n\n✨ <i>Дальше я пишу сам: предупрежу заранее и скажу, когда включат свет. Кнопки — внизу.</i>";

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
    return void (await ctx.put(uid, "screen", (p ? "🤔 Не хватает номера дома.\n\n" : "🤔 Не понял.\n\n") + howTo(choosing(u)),
      { markup: errMarkup(u) }));
  }
  if (p.kind === "ask_sub") {
    return void (await ctx.put(uid, "screen", `Уточни подгруппу очереди ${p.n}:`, {
      markup: inline([[{ text: `${p.n}.1`, data: `q:${p.n}.1` }, { text: `${p.n}.2`, data: `q:${p.n}.2` }]]),
    }));
  }
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можно до ${MAX_SUBS} адресов. Удали лишний в «${BTN.my}».`));
  const t = now(), td = today(t);
  if (p.kind === "group") {
    if (u.subs.some((s) => s.group === p.group)) {
      finishChoice(u, p.group);
      await ctx.saveUser(uid);
      return void (await backToMenu(ctx, uid, `Очередь <b>${showGroup(p.group)}</b> уже есть в «${BTN.my}».`));
    }
    u.subs.push({ group: p.group, since: t });
    finishChoice(u, p.group);
    await ctx.saveUser(uid);
    return void (await sendSubscribed(ctx, uid, p.group, `✅ <b>Подписал на очередь ${showGroup(p.group)}</b>\n\n`, td));
  }
  await findAndSubscribe(ctx, uid, p.city, p.street, p.house, text, fromPending);
}

/** Найти дом в базе ДТЭК (справочник и дома — из кэша в базе) и подписать. */
async function findAndSubscribe(ctx: Ctx, uid: string, city: string, street: string, house: string, text: string, fromPending = false) {
  const st = ctx.st, u = st.users[uid];
  if (!fromPending) await ctx.put(uid, "temp", "🔎 Ищу адрес в базе ДТЭК…");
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
      await ctx.put(uid, "screen", "⏳ Сайт ДТЭК сейчас не отвечает. Адрес запомнил — проверю при следующей проверке графика и напишу.");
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
    return void (await backToMenu(ctx, uid, `Этот адрес уже есть: <b>${esc(addrLabel(res))}</b>.`));
  }
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можно до ${MAX_SUBS} адресов. Удали лишний в «${BTN.my}».`));
  const g = info.groups[0] || null;
  const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
  st.addrs[aid] = { ...res, group: g, home: sig };
  await ctx.saveAddr(aid);
  u.subs.push({ addr: aid, since: t });
  finishChoice(u, aid);
  await ctx.saveUser(uid);
  const label = esc(addrLabel(res));
  if (!g) {
    return void (await backToMenu(ctx, uid, `✅ Добавил <b>${label}</b>.\nДТЭК не относит этот дом ни к одной очереди — по графику его ` +
      "не отключают. Если появится внеплановое отключение, сообщу."));
  }
  let msg = `✅ <b>Готово!</b>\n🏠 ${label} → очередь <b>${showGroup(g)}</b>\n\n`;
  if (sig && isUnscheduled(info.subType)) msg += `⚡ ${esc(sig.replace(/\|/g, " "))}\n\n`;
  await sendSubscribed(ctx, uid, g, msg, td);
}

const streetLabel = (city: string, street: string) => addrLabel({ city, street, house: "" }).trim();

/** Пришла геолокация: точка → адрес на карте → дом в базе ДТЭК → «Это твой дом?». */
async function handleLocation(ctx: Ctx, uid: string, loc: { latitude: number; longitude: number }) {
  const u = ctx.st.users[uid];
  if (tooMany(u)) return void (await ctx.put(uid, "screen", `Можно до ${MAX_SUBS} адресов. Удали лишний в «${BTN.my}».`));
  await ctx.put(uid, "temp", "📍 Ищу адрес по геолокации…");
  let r;
  try {
    r = await resolveGeo(ctx.dtek, await reverseGeocode(loc.latitude, loc.longitude));
  } catch (e: any) {
    console.log("геолокация:", String(e?.message || e).slice(0, 300));
    await ctx.put(uid, "screen", "😕 Не получилось определить адрес: карта или сайт ДТЭК сейчас не отвечают.\n\n" + howTo(false));
    return void (await ctx.clear(uid, "temp"));
  }
  if (r.kind === "addr") {
    u.geo = r.res; delete u.geoStreet;
    await ctx.saveUser(uid);
    const g = r.groups[0];
    await ctx.put(uid, "screen", `📍 <b>Похоже, это твой дом:</b>\n🏠 ${esc(addrLabel(r.res))}` +
      (g ? ` → очередь <b>${showGroup(g)}</b>` : " <i>(вне очередей)</i>") +
      "\n\n<i>Геолокация бывает неточной — проверь номер дома.</i>", {
      markup: inline([[{ text: "✅ Да, это мой дом", data: "geo:ok" }], [{ text: "✏️ Другой номер дома", data: "geo:house" }]]),
    });
  } else if (r.kind === "street") {
    u.geoStreet = { city: r.city, street: r.street }; delete u.geo;
    await ctx.saveUser(uid);
    await ctx.put(uid, "screen", `📍 Ты на улице <b>${esc(streetLabel(r.city, r.street))}</b>.\n\n✍️ Напиши номер дома — например <i>1а</i>.`);
  } else {
    const where = r.place?.display ? `\n<i>На карте: ${esc(r.place.display)}</i>` : "";
    await ctx.put(uid, "screen", `😕 По этой точке не нашёл дом в базе ДТЭК.${where}\n\n${howTo(false)}`);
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
    "сегодня": "/today", "сьогодні": "/today", "завтра": "/tomorrow", "погода": "/weather", "статус": "/status",
    "сейчас": "/status", "настройки": "/settings", "мои адреса": "/my",
    [BTN.pick.toLowerCase()]: "/pick", [BTN.cancel.toLowerCase()]: "/cancel", "отмена": "/cancel",
  };
  return byBtn[low] || "";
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
    else { st.meta.owner ||= (await ctx.store.hget("meta", "owner")) || ""; await ctx.owner(`👤 К боту подключился(ась): <b>${esc(personName(chat))}</b>`); }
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
  const needsSubs = ["/today", "/tomorrow", "/status", "/morning"].includes(cmd);
  if (needsSubs && !u.subs.length) {
    if (!ctx.prompted.has(uid)) { await ctx.put(uid, "screen", "У тебя пока нет адресов.\n\n" + howTo(true)); ctx.prompted.add(uid); }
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
      return void (await ctx.put(uid, "screen", "🔢 <b>Выбери свою очередь</b>\n<i>Её можно узнать на сайте ДТЭК или просто прислать мне адрес.</i>", { markup: queueKb() }));
    case cmd === "/cancel":
      delete u.replace; delete u.adding; delete u.geo; delete u.geoStreet;
      await ctx.saveUser(uid);
      return void (await backToMenu(ctx, uid, u.subs.length ? "↩️ Хорошо, ничего не меняю." : "Пришли адрес, геолокацию или выбери очередь."));
    case cmd === "/help": await ctx.put(uid, "kb", HELP, { markup: MAIN_KB }); return void (await ctx.clear(uid, "screen"));
    case cmd === "/my" || cmd === "/list": return void (await ctx.put(uid, "screen", myText(st, uid), { markup: myKb(st, uid) }));
    case cmd === "/settings": return void (await ctx.put(uid, "screen", settingsText(u), { markup: settingsKb(u) }));
    case cmd.startsWith("/del"): {
      const n = Number(cmd.slice(4) || text.split(/\s+/)[1] || "");
      let done = "";
      if (Number.isInteger(n) && n >= 1 && n <= u.subs.length) {
        const [gone] = u.subs.splice(n - 1, 1);
        await ctx.saveUser(uid);
        done = `🗑 Удалил: ${esc(subLabel(st, gone))}\n\n`;
      }
      return void (await ctx.put(uid, "screen", done + myText(st, uid), { markup: myKb(st, uid) }));
    }
    case cmd === "/stop":
      delete st.users[uid];
      await ctx.store.hdel("users", uid);
      await ctx.put(uid, "kb", "👋 Отписал от всех уведомлений. Чтобы вернуться — нажми /start.", { markup: { remove_keyboard: true } });
      return void (await ctx.clear(uid, "screen", "temp"));
    case cmd === "/today" || cmd === "/tomorrow": {
      const sel = cmd === "/tomorrow" ? 1 : 0;
      const photos = await cardsFor(st, uid, t);
      return void (await ctx.put(uid, "screen", dayText(st, uid, addDays(td, sel), td, !photos.length), { markup: dayKb(sel), photos }));
    }
    case cmd === "/status": return void (await ctx.put(uid, "screen", statusText(st, uid, t)));
    case cmd === "/weather": {
      const [text, photos] = await Promise.all([weatherText(ctx.store, userCity(st, uid), td, parts(t).h), weatherCards(st, ctx.store, uid, t)]);
      return void (await ctx.put(uid, "screen", text, { photos }));
    }
    case cmd === "/morning": {
      const mm = await morningMsg(ctx, uid, t);
      return void (await ctx.put(uid, "screen", mm.text, { photos: mm.photos }));
    }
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
  let toast = "";
  const u = st.users[uid];
  if (!u) {
    await tgSoft("answerCallbackQuery", { callback_query_id: cq.id, text: "Нажми /start" });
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
    await ctx.put(uid, "screen", "🔢 <b>Выбери свою очередь</b>\n<i>Её можно узнать на сайте ДТЭК или просто прислать мне адрес.</i>", { markup: queueKb() });
  } else if (data.startsWith("q:")) {
    await addSubscription(ctx, uid, data.slice(2));
  } else if (data === "add") {
    // внизу — геолокация / очередь / отмена; дальше — адрес текстом или кнопкой
    if (u.subs.length >= MAX_SUBS) toast = `Можно до ${MAX_SUBS} адресов — сначала удали лишний`;
    else {
      u.adding = true; delete u.replace;
      await ctx.saveUser(uid);
      await ctx.put(uid, "kb", `➕ <b>Новый адрес или очередь</b>\n\n${howTo(true)}`, { markup: chooseKb(true) });
      await ctx.clear(uid, "screen");
    }
  } else if (data.startsWith("chg:")) {
    const key = data.slice(4);
    const sub = u.subs.find((s) => subKey(s) === key);
    if (!sub) toast = "Этого адреса уже нет";
    else {
      u.replace = key; delete u.adding;
      await ctx.saveUser(uid);
      await ctx.put(uid, "kb", `✏️ <b>Меняем:</b> ${esc(subLabel(st, sub))}\n\nНа что поменять?\n${howTo(true)}`, { markup: chooseKb(true) });
      await ctx.clear(uid, "screen");
    }
  } else if (data === "geo:ok") {
    if (!u.geo) toast = "Это уже неактуально — отправь геолокацию ещё раз";
    else {
      const res = u.geo;
      try {
        const info = houseInfo((await ctx.dtek.houses(res.city, res.street))[res.house]);
        await subscribeAddress(ctx, uid, res, info);
      } catch (e: any) {
        console.log("геолокация → подписка:", String(e?.message || e).slice(0, 200));
        toast = "Сайт ДТЭК не ответил — попробуй ещё раз";
      }
    }
  } else if (data === "geo:house") {
    if (u.geo) { u.geoStreet = { city: u.geo.city, street: u.geo.street }; delete u.geo; await ctx.saveUser(uid); }
    if (!u.geoStreet) toast = "Отправь геолокацию ещё раз";
    else await edit(`✍️ Напиши номер дома на улице <b>${esc(streetLabel(u.geoStreet.city, u.geoStreet.street))}</b> — например <i>1а</i>.`);
  } else if (data.startsWith("del:")) {
    const key = data.slice(4);
    const i = u.subs.findIndex((s) => subKey(s) === key);
    if (i >= 0) {
      const [gone] = u.subs.splice(i, 1);
      await ctx.saveUser(uid);
      toast = `Удалил: ${subLabel(st, gone)}`.slice(0, 190);
    }
    if (!u.subs.length) { // адресов не осталось — внизу снова выбор дома
      await ctx.put(uid, "kb", `Адресов не осталось.\n\n${howTo(true)}`, { markup: chooseKb(false) });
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
    toast = "Сохранил ✅";
    await edit(settingsText(u), settingsKb(u));
  }
  await tgSoft("answerCallbackQuery", { callback_query_id: cq.id, ...(toast ? { text: toast } : {}) });
}

// ================================================================ изменения на сайте → уведомления

async function refreshAddresses(ctx: Ctx) {
  const st = ctx.st;
  const used = new Set(Object.values(st.users).flatMap((u) => (u.subs || []).filter((s) => s.addr).map((s) => s.addr!)));
  for (const aid of [...used].sort()) {
    const a = st.addrs[aid];
    if (!a) continue;
    let rec: any;
    try {
      rec = (await ctx.dtek.houses(a.city, a.street, true))[a.house];
    } catch (e: any) {
      console.log("дома:", String(e?.message || e).slice(0, 200));
      return;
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
        await ctx.put(uid, `addr:${aid}`, `🔀 <b>Дом перевели в другую очередь</b>\n🏠 ${esc(addrLabel(a))}\n${showGroup(old)} → <b>${showGroup(newg)}</b>\n\n${scheduleBlock(st, newg, today())}`);
      }
    } else if (newg && newg !== a.group) { a.group = newg; changed = true; }
    const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
    const prev = a.home || "";
    if (sig !== prev) {
      let text = "";
      if (sig && isUnscheduled(info.subType)) {
        const when = [info.start && `с ${info.start}`, info.end && `до ${info.end}`].filter(Boolean).join(" ");
        text = `⚡ <b>Внеплановое отключение</b>\n🏠 ${esc(addrLabel(a))}\n\n${esc(info.subType)}` + (when ? `\n🕒 ${esc(when)} <i>(ориентировочно)</i>` : "");
      } else if (!sig && prev && isUnscheduled(prev.split("|")[0])) {
        text = `💡 <b>Внеплановое отключение закончилось</b>\n🏠 ${esc(addrLabel(a))}\n<i>ДТЭК больше не показывает его по адресу.</i>`;
      }
      if (text) for (const uid of addrUsers(st, aid)) await ctx.put(uid, `addr:${aid}`, text);
      a.home = sig; changed = true;
    }
    if (changed) await ctx.saveAddr(aid);
  }
  const gone = Object.keys(st.addrs).filter((k) => !used.has(k));
  if (gone.length) { await ctx.store.hdel("addrs", ...gone); gone.forEach((k) => delete st.addrs[k]); }
}

async function refreshSchedules(ctx: Ctx) {
  const st = ctx.st, fact = ctx.dtek.fact, td = today();
  const upd = String(fact.update || "").trim();
  const updLine = upd ? `\n<i>ДТЭК обновил: ${esc(upd)}</i>` : "";
  const groups = usedGroups(st);
  for (const g of [...groups].sort()) {
    const fresh = groupDays(fact, g, td);
    if (!st.gsched[g]) {
      st.gsched[g] = fresh;
      await ctx.saveGroup(g);
      for (const [uid, info] of Object.entries(subscribers(st, g))) {
        await ctx.put(uid, `sched:${g}`, `📬 <b>График очереди ${showGroup(g)}</b>\n${groupLine(g, info.labels)}\n\n${scheduleBlock(st, g, td)}\n${LEGEND}`);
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
      const head = old == null ? (d === addDays(td, 1) ? "📬 <b>Вышел график на завтра</b>" : "📬 <b>Новый график</b>") : "🔄 <b>ДТЭК изменил график</b>";
      const tail = old == null ? "" : `\n<i>было: ${shortDay(old)}</i>`;
      for (const [uid, info] of Object.entries(subscribers(st, g))) {
        await ctx.put(uid, `sched:${g}`, `${head}\n${groupLine(g, info.labels)}\n\n${dayBlock(slots, d, td, true)}${tail}${updLine}`);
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

// ================================================================ точки входа

/** Периодическая проверка: график ДТЭК, адреса, напоминания, «свет включили», утренняя сводка. */
export async function tick(opts: { force?: boolean; morningNow?: boolean; store?: Store } = {}) {
  const store = opts.store || getStore();
  if (!(await store.lock("tick", 240))) return { ok: true, skipped: "уже идёт другая проверка" };
  const st = await loadState(store);
  const ctx = new Ctx(store, st);
  const t = now();
  const report: Record<string, any> = { users: Object.keys(st.users).length };
  try {
    await store.hset("meta", { last_tick: String(t) });
    const stale = !st.meta.fact_at || t - Number(st.meta.fact_at) >= REFRESH_MIN * 60000;
    if ((Object.keys(st.users).length && stale) || opts.force) {
      if (await ctx.dtek.ready()) {
        const fail = Number(st.meta.fail || 0);
        if (fail >= FAIL_ALERT_AFTER) await ctx.owner("✅ Снова получаю график ДТЭК.");
        const meta = { fail: "0", fact_at: String(t), last_update: String(ctx.dtek.fact.update || ""), last_source: ctx.dtek.name };
        Object.assign(st.meta, meta);
        await store.hset("meta", meta);
        if ("fact" in st.meta) { await store.hdel("meta", "fact"); delete st.meta.fact; } // старый формат: весь график целиком
        await refreshAddresses(ctx);
        await refreshSchedules(ctx);
        if ((await ctx.dtek.streetsAge()) > 86400e3) {
          try { await ctx.dtek.streets(true); } catch (e: any) { console.log("справочник улиц:", String(e?.message || e)); }
        }
        await retryPending(ctx);
        report.source = ctx.dtek.name;
      } else {
        const fail = Number(st.meta.fail || 0) + 1;
        st.meta.fail = String(fail);
        await store.hset("meta", { fail: String(fail), last_err: ctx.dtek.err.slice(0, 500) });
        if (fail === FAIL_ALERT_AFTER) {
          await ctx.owner(`⚠️ <b>Не получается достать график с сайта ДТЭК</b> (уже ${fail} проверок подряд).\n` +
            "Напоминания идут по последнему известному графику. Проверь вручную: dtek-oem.com.ua/ua/shutdowns\n" +
            `<i>${esc(ctx.dtek.err).slice(0, 300)}</i>`);
        }
        report.error = ctx.dtek.err;
      }
    }
    if (opts.morningNow) {
      for (const [uid, u] of Object.entries(st.users)) if (u.subs?.length) {
        const mm = await morningMsg(ctx, uid, t);
        await ctx.put(uid, "morning", mm.text, { photos: mm.photos });
      }
    }
    await sendDue(ctx, t);
    const cities = [...new Set(Object.keys(st.users).filter((uid) => st.users[uid].subs?.length).map((uid) => userCity(st, uid)))];
    for (const c of cities) await warmWeather(store, c, today(t));
    report.groups = [...usedGroups(st)].map(showGroup);
    report.sent = ctx.log.length;
  } finally {
    await ctx.dtek.close();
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
  } finally {
    await ctx.dtek.close();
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
  { command: "today", description: "💡 График на сегодня" },
  { command: "tomorrow", description: "📅 График на завтра" },
  { command: "status", description: "📊 Что сейчас со светом" },
  { command: "weather", description: "🌤 Погода на сегодня" },
  { command: "my", description: "🏠 Мои адреса" },
  { command: "settings", description: "⚙️ Настройки уведомлений" },
  { command: "morning", description: "☀️ Утренняя сводка сейчас" },
  { command: "stop", description: "Отписаться от всего" },
];
/** Имя бота в Telegram (вверху чата и в списке чатов). Ник (@…) меняется только в @BotFather. */
export const BOT_NAME = "Есть свет? 💡";

export const BOT_DESCRIPTION =
  "💡 Графики отключений света ДТЭК Одесские электросети.\n\n" +
  "Пришли адрес или геолокацию — и я буду:\n⏰ предупреждать перед отключением\n💡 писать, когда включат свет\n" +
  "📬 присылать график на завтра и его изменения\n⚡ сообщать о внеплановых отключениях\n☀️ по утрам — свет и погода на день";
export const BOT_SHORT_DESCRIPTION = "Графики отключений ДТЭК Одесса: напоминания, «свет включили», погода.";

export { HELP };
