import { createHash } from "crypto";
import {
  CRON_SECRET, FAIL_ALERT_AFTER, LEAD_MIN, LOOKAHEAD_MIN, MAX_SUBS, MORNING_ON, MORNING_TIME, NOTIFY_ON,
  ON_GRACE_MIN, REFRESH_MIN, DEFAULT_CITY,
} from "./config";
import { AddressError, addrId, addrLabel, houseInfo, parseUserText, resolveText, type Resolved } from "./address";
import { Dtek, SourceError } from "./dtek";
import {
  dayTitle, fmtDay, fmtDur, fmtEnd, groupDays, horizonOf, isUnscheduled, relDay, Sched, shortDay, showGroup,
  timeline,
} from "./schedule";
import { getStore, type Store } from "./store";
import { makeSender, type Sender } from "./telegram";
import { addDays, diffDays, hhmm, localToMs, now, parts, today } from "./time";
import { weatherText } from "./weather";

// ---------------------------------------------------------------- состояние

type Sub = { addr?: string; group?: string; since: number };
type User = { name: string; subs: Sub[]; joined: number };
type Addr = Resolved & { group: string | null; home: string };
type State = {
  users: Record<string, User>; addrs: Record<string, Addr>; gsched: Record<string, Sched>;
  meta: Record<string, string>; sent: Record<string, string>; pending: Record<string, string[]>;
};

const parseAll = <T>(h: Record<string, string>): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(h || {})) {
    try { out[k] = JSON.parse(v); } catch { /* битая запись */ }
  }
  return out;
};

async function loadState(store: Store): Promise<State> {
  const [users, addrs, gsched, meta, sent, pending] = await Promise.all(
    ["users", "addrs", "gsched", "meta", "sent", "pending"].map((k) => store.hgetall(k)));
  return {
    users: parseAll<User>(users), addrs: parseAll<Addr>(addrs), gsched: parseAll<Sched>(gsched),
    meta: meta || {}, sent: sent || {}, pending: parseAll<string[]>(pending),
  };
}

class Ctx {
  prompted = new Set<string>();
  dtek = new Dtek();
  log: [string, string][] = [];
  send: Sender;
  constructor(public store: Store, public st: State) {
    this.send = makeSender(async (uid) => {
      delete this.st.users[uid];
      await this.store.hdel("users", uid);
    }, this.log);
  }
  get fact(): any {
    if (this.dtek.fact) return this.dtek.fact;
    try { return this.st.meta.fact ? JSON.parse(this.st.meta.fact) : null; } catch { return null; }
  }
  saveUser = (uid: string) => this.store.hset("users", { [uid]: JSON.stringify(this.st.users[uid]) });
  saveAddr = (aid: string) => this.store.hset("addrs", { [aid]: JSON.stringify(this.st.addrs[aid]) });
  saveGroup = (g: string) => this.store.hset("gsched", { [g]: JSON.stringify(this.st.gsched[g]) });
  owner = async (text: string) => { if (this.st.meta.owner) await this.send(this.st.meta.owner, text); };
}

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------- подписки

const subGroup = (st: State, s: Sub) => (s.addr ? st.addrs[s.addr]?.group ?? null : s.group ?? null);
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

// ---------------------------------------------------------------- тексты

const featuresText = () =>
  `Предупреждаю за ${fmtDur(LEAD_MIN)} до отключения${NOTIFY_ON ? ", пишу «свет включили»" : ""}, ` +
  "сообщаю, когда ДТЭК меняет график и публикует график на завтра" +
  (MORNING_ON ? `, а около ${MORNING_TIME} присылаю сводку: свет и погода на день.` : ".");

const HOW_TO = "Пришли адрес одной строкой: <b>населённый пункт, улица, дом</b>, например «Лиманка, Перлинна, 1а». " +
  "Если это Одесса, город можно не писать: «Дерибасівська, 5». Или просто номер очереди, например <b>5.1</b>.";

const HELP = "<b>Команды</b>\n/today — свет сегодня\n/tomorrow — завтра\n/status — что сейчас\n/weather — погода\n" +
  "/morning — утренняя сводка\n/my — мои адреса\n/stop — отписаться от всего\n\n" +
  "Добавить адрес — просто пришли его, например «Лиманка, Перлинна, 1а» или «5.1».";

function myText(st: State, uid: string): string {
  const subs = st.users[uid]?.subs || [];
  if (!subs.length) return "У тебя пока нет адресов. " + HOW_TO;
  return ["📋 <b>Твои адреса и очереди</b>", ...subs.map((s, i) => {
    const g = subGroup(st, s);
    const tail = g && s.addr ? ` · очередь ${showGroup(g)}` : g ? "" : " · вне графика";
    return `${i + 1}. ${esc(subLabel(st, s))}${tail} — удалить: /del${i + 1}`;
  })].join("\n");
}

function welcomeText(st: State, uid: string): string {
  const lines = ["👋 <b>Привет! Это свет-бот</b> — графики отключений ДТЭК Одесские электросети.", "", featuresText(), ""];
  if (st.users[uid]?.subs?.length) lines.push(myText(st, uid), "", "Добавить ещё — просто пришли адрес или очередь.");
  else lines.push(HOW_TO);
  return lines.join("\n");
}

function scheduleBlock(st: State, g: string, t: string): string {
  const sched = st.gsched[g] || {};
  const days = Object.keys(sched).sort().filter((d) => diffDays(d, t) >= 0);
  return days.length ? days.map((d) => fmtDay(sched[d], d, t)).join("\n\n") : "Графика пока нет.";
}

const currentOff = (st: State, g: string, t: number) =>
  timeline(st.gsched[g] || {}).find((x) => x.k === "0" && x.s <= t && t < x.e);

function reminderText(line: string, s: number, e: number, t: number): string {
  const mins = (s - t) / 60000;
  const head = mins >= 1 ? `⏰ <b>Через ${fmtDur(mins)} отключение света</b>` : "🔴 <b>Сейчас по графику нет света</b>";
  const ref = parts(s).date;
  return `${head}\n${line}\n🔴 ${hhmm(s)}–${fmtEnd(e, ref)} · ${fmtDur((e - s) / 60000)}\n💡 По графику свет вернётся в ${fmtEnd(e, ref)}`;
}

function powerOnText(st: State, line: string, iv: { s: number; e: number }, tl: ReturnType<typeof timeline>, idx: number,
  addrs: string[], t: number): string {
  const { s, e } = iv;
  const lines = [`💡 <b>Свет включили</b> — по графику в ${hhmm(e)}`, line,
    `Без света было ${fmtDur((e - s) / 60000)} (${hhmm(s)}–${fmtEnd(e, parts(s).date)})`];
  const nxt = tl[idx + 1];
  if (nxt && nxt.k === "?" && nxt.s === e) lines.push(`🟡 Но до ${fmtEnd(nxt.e, parts(e).date)} возможно отключение`);
  const later = tl.find((x) => x.k === "0" && x.s >= e);
  lines.push(later ? `Следующее отключение: ${relDay(parts(later.s).date, today(t))} ${hhmm(later.s)}–${fmtEnd(later.e, parts(later.s).date)}`
    : "Дальше отключений в графике нет");
  for (const aid of addrs) if (homeUnscheduled(st.addrs[aid])) lines.push(`⚠️ Но ДТЭК показывает по адресу: ${esc(st.addrs[aid].home.split("|")[0])}`);
  return lines.join("\n");
}

function statusText(st: State, uid: string, t: number): string {
  const lines = ["📊 <b>Статус</b>"];
  if (st.meta.fact_at) lines.push(`Проверка графика: ${dayTitle(today(+st.meta.fact_at), today(t))} ${hhmm(+st.meta.fact_at)}`);
  if (+st.meta.fail) lines.push(`⚠️ Последние ${st.meta.fail} попыток получить график не удались`);
  if (st.meta.last_update) lines.push(`ДТЭК обновил график: ${esc(st.meta.last_update)}`);
  const ug = userGroups(st, uid);
  for (const [g, info] of Object.entries(ug)) {
    lines.push("", groupLine(g, info.labels));
    const tl = timeline(st.gsched[g] || {}).filter((x) => x.k === "0" && x.e > t);
    const cur = tl.find((x) => x.s <= t && t < x.e);
    lines.push(cur ? `Сейчас: 🔴 по графику света нет до ${fmtEnd(cur.e, today(t))}` : "Сейчас: 🟢 по графику свет есть");
    const nxt = tl.find((x) => x.s > t);
    if (nxt) lines.push(`Следующее отключение: ${relDay(parts(nxt.s).date, today(t))} ${hhmm(nxt.s)}–${fmtEnd(nxt.e, parts(nxt.s).date)}`);
    else if (!cur) lines.push("Отключений в известном графике больше нет");
    for (const aid of info.addrs) if (homeUnscheduled(st.addrs[aid])) lines.push(`⚡ ${esc(st.addrs[aid].home.replace(/\|/g, " "))}`);
  }
  if (!Object.keys(ug).length) lines.push("", HOW_TO);
  return lines.join("\n");
}

function dayText(st: State, uid: string, day: string, t: string): string {
  const parts_ = Object.entries(userGroups(st, uid)).map(([g, info]) =>
    `${groupLine(g, info.labels)}\n${fmtDay(st.gsched[g]?.[day], day, t)}`);
  return parts_.join("\n\n") || HOW_TO;
}

const WD_FULL = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
const MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];

async function morningText(ctx: Ctx, uid: string, t: number): Promise<string> {
  const st = ctx.st, p = parts(t), day = p.date;
  const out = [`☀️ <b>Доброе утро!</b> ${WD_FULL[p.wd]}, ${p.d} ${MONTHS[p.m - 1]}`];
  for (const [g, info] of Object.entries(userGroups(st, uid))) {
    const head = "💡 <b>Свет</b> · " + (info.labels.length ? esc(info.labels.join("; ")) + " · " : "") + `очередь ${showGroup(g)}`;
    let body = fmtDay(st.gsched[g]?.[day], day, day, false);
    const cur = currentOff(st, g, t);
    if (cur) body = `Сейчас света нет до ${fmtEnd(cur.e, day)}\n` + body;
    for (const aid of info.addrs) if (homeUnscheduled(st.addrs[aid])) body += `\n⚡ ${esc(st.addrs[aid].home.replace(/\|/g, " "))}`;
    out.push(`${head}\n${body}`);
  }
  out.push(await weatherText(ctx.store, userCity(st, uid), day, p.h));
  return out.join("\n\n");
}

// ---------------------------------------------------------------- сообщения пользователей

async function ensureGroup(ctx: Ctx, g: string) {
  if (ctx.st.gsched[g] || !ctx.fact) return;
  ctx.st.gsched[g] = groupDays(ctx.fact, g, today());
  await ctx.store.hsetnx("gsched", g, JSON.stringify(ctx.st.gsched[g]));
}

async function addSubscription(ctx: Ctx, uid: string, text: string, fromPending = false) {
  const st = ctx.st, u = st.users[uid];
  const p = parseUserText(text);
  if (!p || p.kind === "need_house") return void (await ctx.send(uid, (p ? "Не хватает номера дома. " : "Не понял 🙂 ") + HOW_TO));
  if (p.kind === "ask_sub") return void (await ctx.send(uid, `Уточни подгруппу: <b>${p.n}.1</b> или <b>${p.n}.2</b>?`));
  if (u.subs.length >= MAX_SUBS) return void (await ctx.send(uid, `Можно до ${MAX_SUBS} адресов. Удали лишний в /my.`));
  const t = now(), td = today(t);
  const tail = `${featuresText()}\n\nЕщё адрес — просто пришли его. /my — список · /help — команды`;
  if (p.kind === "group") {
    if (u.subs.some((s) => s.group === p.group)) return void (await ctx.send(uid, `Очередь ${showGroup(p.group)} уже есть в /my.`));
    u.subs.push({ group: p.group, since: t });
    await ctx.saveUser(uid);
    if (!ctx.fact) await ctx.dtek.ready();
    await ensureGroup(ctx, p.group);
    return void (await ctx.send(uid, `✅ <b>Подписал на очередь ${showGroup(p.group)}</b>\n\n${scheduleBlock(st, p.group, td)}\n\n${tail}`));
  }
  if (!fromPending) await ctx.send(uid, "🔎 Ищу адрес в базе ДТЭК…");
  let res: Resolved, info;
  try {
    if (!(await ctx.dtek.ready())) throw new SourceError(ctx.dtek.err || "сайт ДТЭК недоступен");
    res = await resolveText(ctx.dtek, p.city, p.street, p.house);
    info = houseInfo((await ctx.dtek.houses(res.city, res.street))[res.house]);
  } catch (e: any) {
    if (e instanceof AddressError) return void (await ctx.send(uid, `🤔 ${esc(e.message)}\n\n${HOW_TO}`));
    console.log("поиск адреса:", String(e?.message || e).slice(0, 300));
    if (!fromPending) {
      const pend = [...(st.pending[uid] || []), text];
      st.pending[uid] = pend;
      await ctx.store.hset("pending", { [uid]: JSON.stringify(pend) });
      await ctx.send(uid, "Сайт ДТЭК сейчас не отвечает. Адрес запомнил — проверю при следующей проверке графика и напишу.");
    }
    return;
  }
  const aid = addrId(res);
  if (u.subs.some((s) => s.addr === aid)) return void (await ctx.send(uid, `Этот адрес уже есть: ${esc(addrLabel(res))}. /my — список`));
  const g = info.groups[0] || null;
  const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
  st.addrs[aid] = { ...res, group: g, home: sig };
  await ctx.saveAddr(aid);
  u.subs.push({ addr: aid, since: t });
  await ctx.saveUser(uid);
  const label = esc(addrLabel(res));
  if (!g) {
    return void (await ctx.send(uid, `✅ Добавил <b>${label}</b>.\nДТЭК не относит этот дом ни к одной очереди — по графику его ` +
      "не отключают. Если появится внеплановое отключение, сообщу."));
  }
  await ensureGroup(ctx, g);
  let msg = `✅ <b>Готово!</b> ${label} → очередь <b>${showGroup(g)}</b>\n\n`;
  const cur = currentOff(st, g, t);
  if (cur) msg += `🔴 Сейчас по графику света нет до ${fmtEnd(cur.e, td)}\n\n`;
  if (sig && isUnscheduled(info.subType)) msg += `⚡ ${esc(sig.replace(/\|/g, " "))}\n\n`;
  await ctx.send(uid, `${msg}${scheduleBlock(st, g, td)}\n\n${tail}`);
}

async function handleUpdate(ctx: Ctx, upd: any) {
  const st = ctx.st;
  const msg = upd?.message || {};
  const chat = msg.chat || {};
  if (chat.type !== "private" || !chat.id) return;
  const uid = String(chat.id), text = String(msg.text || "").trim();
  if (!text) return;
  if (!st.users[uid]) {
    st.users[uid] = { name: personName(chat), subs: [], joined: now() };
    await ctx.saveUser(uid);
    if (await ctx.store.hsetnx("meta", "owner", uid)) st.meta.owner = uid;
    else { st.meta.owner ||= (await ctx.store.hget("meta", "owner")) || ""; await ctx.owner(`👤 К свет-боту подключился(ась): ${esc(personName(chat))}`); }
  }
  const u = st.users[uid];
  const low = text.toLowerCase();
  const cmd = low.startsWith("/") ? low.split(/\s+/)[0].split("@")[0] : "";
  const t = now(), td = today(t);
  const needsSubs = ["/today", "/tomorrow", "/status", "/morning", "/my", "/list"].includes(cmd) || cmd.startsWith("/del");
  if (needsSubs && !u.subs.length) {
    if (!ctx.prompted.has(uid)) { await ctx.send(uid, "У тебя пока нет адресов. " + HOW_TO); ctx.prompted.add(uid); }
    return;
  }
  switch (true) {
    case cmd === "/start":
      if (ctx.prompted.has(uid) && !u.subs.length) return;
      ctx.prompted.add(uid);
      return void (await ctx.send(uid, welcomeText(st, uid)));
    case cmd === "/help": return void (await ctx.send(uid, HELP));
    case cmd === "/my" || cmd === "/list": return void (await ctx.send(uid, myText(st, uid)));
    case cmd.startsWith("/del"): {
      const num = cmd.slice(4) || low.split(/\s+/)[1] || "";
      const n = Number(num);
      if (Number.isInteger(n) && n >= 1 && n <= u.subs.length) {
        const [gone] = u.subs.splice(n - 1, 1);
        await ctx.saveUser(uid);
        return void (await ctx.send(uid, `Удалил: ${esc(subLabel(st, gone))}.\n\n${myText(st, uid)}`));
      }
      return void (await ctx.send(uid, myText(st, uid)));
    }
    case cmd === "/stop":
      delete st.users[uid];
      await ctx.store.hdel("users", uid);
      return void (await ctx.send(uid, "Отписал от всех уведомлений. Чтобы вернуться — нажми /start."));
    case cmd === "/today" || low === "сегодня" || low === "сьогодні": return void (await ctx.send(uid, dayText(st, uid, td, td)));
    case cmd === "/tomorrow" || low === "завтра": return void (await ctx.send(uid, dayText(st, uid, addDays(td, 1), td)));
    case cmd === "/status": return void (await ctx.send(uid, statusText(st, uid, t)));
    case cmd === "/weather" || low === "погода": return void (await ctx.send(uid, await weatherText(ctx.store, userCity(st, uid), td, parts(t).h)));
    case cmd === "/morning": return void (await ctx.send(uid, await morningText(ctx, uid, t)));
    case !!cmd: return void (await ctx.send(uid, HELP));
    default: return addSubscription(ctx, uid, text);
  }
}

// ---------------------------------------------------------------- изменения на сайте → уведомления

async function refreshAddresses(ctx: Ctx) {
  const st = ctx.st;
  const used = new Set(Object.values(st.users).flatMap((u) => (u.subs || []).filter((s) => s.addr).map((s) => s.addr!)));
  for (const aid of [...used].sort()) {
    const a = st.addrs[aid];
    if (!a) continue;
    let rec: any;
    try {
      rec = (await ctx.dtek.houses(a.city, a.street))[a.house];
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
        await ctx.send(uid, `🔀 <b>Очередь изменилась: ${showGroup(old)} → ${showGroup(newg)}</b>\n🏠 ${esc(addrLabel(a))}\n\n${scheduleBlock(st, newg, today())}`);
      }
    } else if (newg && newg !== a.group) { a.group = newg; changed = true; }
    const sig = info.subType ? [info.subType, info.start, info.end].join("|") : "";
    const prev = a.home || "";
    if (sig !== prev) {
      let text = "";
      if (sig && isUnscheduled(info.subType)) {
        const when = [info.start && `с ${info.start}`, info.end && `до ${info.end}`].filter(Boolean).join(" ");
        text = `⚡ <b>${esc(info.subType)}</b>\n🏠 ${esc(addrLabel(a))}` + (when ? `\n${esc(when)} (ориентировочно)` : "");
      } else if (!sig && prev && isUnscheduled(prev.split("|")[0])) {
        text = `💡 ДТЭК больше не показывает внеплановое отключение.\n🏠 ${esc(addrLabel(a))}`;
      }
      if (text) for (const uid of addrUsers(st, aid)) await ctx.send(uid, text);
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
    if (!st.gsched[g]) { st.gsched[g] = fresh; await ctx.saveGroup(g); continue; }
    const sched = st.gsched[g];
    let dirty = false;
    for (const d of Object.keys(fresh).sort()) {
      const old = sched[d], slots = fresh[d];
      sched[d] = slots;
      if (old === slots) continue;
      dirty = true;
      const head = old == null ? (d === addDays(td, 1) ? "📅 <b>График на завтра</b>" : "📅 <b>Новый график</b>") : "🔄 <b>Изменился график</b>";
      const tail = old == null ? "" : `\n<i>было: ${shortDay(old)}</i>`;
      for (const [uid, info] of Object.entries(subscribers(st, g))) {
        await ctx.send(uid, `${head}\n${groupLine(g, info.labels)}\n\n${fmtDay(slots, d, td)}${tail}${updLine}`);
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

// ---------------------------------------------------------------- события по времени

function morningDue(u: User, uid: string, t: number, sent: Record<string, string>): number | null {
  if (!MORNING_ON || !u.subs?.length) return null;
  const [hh, mm] = MORNING_TIME.split(":").map(Number);
  if (!Number.isFinite(hh)) return null;
  const due = localToMs(today(t), hh, mm || 0);
  if (sent[`${uid}|morning|${today(t)}`] || t > due + 3 * 3600e3) return null;
  if (u.joined && u.joined > due) return null; // подписался позже — с завтра
  return due;
}

type Ev = { due: number; kind: "rem" | "on" | "morning"; uid: string; g?: string; key: string; run: () => Promise<string> };

function pendingEvents(ctx: Ctx, t: number): Ev[] {
  const st = ctx.st, ev: Ev[] = [];
  for (const [g, sched] of Object.entries(st.gsched)) {
    const subs = subscribers(st, g);
    if (!Object.keys(subs).length) continue;
    const tl = timeline(sched), horizon = horizonOf(sched);
    tl.forEach((iv, idx) => {
      if (iv.k !== "0") return;
      for (const [uid, info] of Object.entries(subs)) {
        const line = groupLine(g, info.labels);
        const kr = `${uid}|${g}|rem|${iv.s}`;
        if (iv.s > info.since && iv.e > t && !st.sent[kr]) {
          ev.push({ due: iv.s - LEAD_MIN * 60000, kind: "rem", uid, g, key: kr, run: async () => reminderText(line, iv.s, iv.e, now()) });
        }
        const ko = `${uid}|${g}|on|${iv.e}`;
        if (NOTIFY_ON && iv.e > info.since && iv.e >= t - ON_GRACE_MIN * 60000 && iv.e < horizon && !st.sent[ko]) {
          ev.push({ due: iv.e, kind: "on", uid, g, key: ko, run: async () => powerOnText(st, line, iv, tl, idx, info.addrs, now()) });
        }
      }
    });
  }
  for (const [uid, u] of Object.entries(st.users)) {
    const due = morningDue(u, uid, t, st.sent);
    if (due != null) ev.push({ due, kind: "morning", uid, key: `${uid}|morning|${today(t)}`, run: () => morningText(ctx, uid, now()) });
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
    const ok = await ctx.send(e.uid, await e.run(), e.kind !== "morning");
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

// ---------------------------------------------------------------- точки входа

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
        const meta = { fail: "0", fact_at: String(t), fact: JSON.stringify(ctx.dtek.fact),
          last_update: String(ctx.dtek.fact.update || ""), last_source: ctx.dtek.name };
        Object.assign(st.meta, meta);
        await store.hset("meta", meta);
        await refreshAddresses(ctx);
        await refreshSchedules(ctx);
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
      for (const [uid, u] of Object.entries(st.users)) if (u.subs?.length) await ctx.send(uid, await morningText(ctx, uid, t));
    }
    await sendDue(ctx, t);
    report.groups = [...usedGroups(st)].map(showGroup);
    report.sent = ctx.log.length;
  } finally {
    await ctx.dtek.close();
    await store.unlock("tick");
  }
  return { ok: true, ...report };
}

/** Сообщение из Telegram (вебхук). Если давно не было проверки — заодно проверяет график. */
export async function handleWebhook(update: any, store: Store = getStore()) {
  const st = await loadState(store);
  const ctx = new Ctx(store, st);
  try {
    await handleUpdate(ctx, update);
  } finally {
    await ctx.dtek.close();
  }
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

export { HELP };
