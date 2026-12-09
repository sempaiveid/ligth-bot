import { TELEGRAM_TOKEN } from "./config";
import { now, parts } from "./time";

export class TelegramError extends Error {}

export async function tg(method: string, params: Record<string, any> = {}): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(20000),
  });
  let obj: any;
  try {
    obj = await r.json();
  } catch {
    throw new TelegramError(`Telegram ${method}: HTTP ${r.status}`);
  }
  if (!obj.ok) throw new TelegramError(`Telegram ${method}: ${obj.description}`);
  return obj.result;
}

/** Отправка файлов (multipart): поля-объекты уходят как JSON, файлы — по именам из files. */
export async function tgForm(method: string, fields: Record<string, any>, files: Record<string, Buffer>, type = "image/png"): Promise<any> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, typeof v === "string" ? v : JSON.stringify(v));
  for (const [k, buf] of Object.entries(files)) fd.append(k, new Blob([new Uint8Array(buf)], { type }), `${k}.${type.split("/")[1]}`);
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN()}/${method}`, { method: "POST", body: fd, signal: AbortSignal.timeout(30000) });
  let obj: any;
  try {
    obj = await r.json();
  } catch {
    throw new TelegramError(`Telegram ${method}: HTTP ${r.status}`);
  }
  if (!obj.ok) throw new TelegramError(`Telegram ${method}: ${obj.description}`);
  return obj.result;
}

/** Длина подписи так, как её считает Telegram: без HTML-тегов, в UTF-16. Лимит подписи к фото — 1024. */
export const visibleLen = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&(lt|gt|amp|quot);/g, "_").length;
export const CAPTION_MAX = 1024;

export type SendOpts = { quiet?: boolean; markup?: any; photos?: Buffer[] };
/** Отправляет и возвращает id отправленных сообщений (null — не получилось). */
export type Sender = (uid: string, text: string, opts?: SendOpts) => Promise<number[] | null>;

/** Удалить сообщения в чате (свои и, в личке, входящие). Старше 48 ч Telegram не даст — молча пропускаем. */
export async function deleteMsgs(chatId: string | number, ids: number[]) {
  const list = [...new Set(ids.filter((x) => Number.isInteger(x)))].slice(0, 100);
  if (list.length) await tgSoft("deleteMessages", { chat_id: Number(chatId), message_ids: list });
}

/** Вызов Telegram без исключений (правка сообщения, ответ на кнопку): «не изменилось» — не ошибка. */
export async function tgSoft(method: string, params: Record<string, any>): Promise<any> {
  if (!TELEGRAM_TOKEN()) return null;
  try {
    return await tg(method, params);
  } catch (e: any) {
    if (!/not modified/i.test(String(e?.message))) console.log(`${method}:`, String(e?.message || e));
    return null;
  }
}

/** Отправка с повтором при обрыве сети. quiet — ночью (23–7) без звука. */
export function makeSender(onBlocked: (uid: string) => Promise<void>, log: [string, string][] = []): Sender {
  return async (uid, text, opts = {}) => {
    log.push([uid, text]);
    if (!TELEGRAM_TOKEN()) {
      console.log(`→ ${uid}\n${text}\n`);
      return [];
    }
    const h = parts(now()).h;
    const silent = !!opts.quiet && (h >= 23 || h < 7);
    const markup = opts.markup ? { reply_markup: opts.markup } : {};
    const blocked = (e: any) => /blocked|deactivated|chat not found/i.test(String(e?.message));
    const ids = (r: any): number[] => (Array.isArray(r) ? r : [r]).map((m) => m?.message_id).filter((x) => Number.isInteger(x));
    let sent: number[] = [];
    const retry = async (fn: () => Promise<any>): Promise<any> => {
      let err: any = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          sent = sent.concat(ids(await fn()));
          return null;
        } catch (e: any) {
          err = e;
          if (e instanceof TelegramError) break; // ответ Telegram — повтор не поможет
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
      return err;
    };
    // Картинки: одна и текст влезает в подпись — одним сообщением; иначе картинки, следом текст.
    const photos = (opts.photos || []).slice(0, 10);
    if (photos.length) {
      // одна картинка — подпись с кнопками; альбом — подпись под альбомом (у альбома кнопок не бывает)
      const asCaption = visibleLen(text) <= CAPTION_MAX && (photos.length === 1 || !opts.markup);
      const err = await retry(() => photos.length === 1
        ? tgForm("sendPhoto", { chat_id: String(uid), disable_notification: String(silent),
          ...(asCaption ? { caption: text, parse_mode: "HTML", ...markup } : {}) }, { photo: photos[0] })
        : tgForm("sendMediaGroup", { chat_id: String(uid), disable_notification: String(silent),
          media: photos.map((_, i) => ({ type: "photo", media: `attach://p${i}`,
            ...(i === 0 && asCaption ? { caption: text, parse_mode: "HTML" } : {}) })) },
          Object.fromEntries(photos.map((p, i) => [`p${i}`, p]))));
      if (!err && asCaption) return sent;
      if (err) {
        console.log("картинка не отправилась:", String(err?.message || err));
        if (blocked(err)) { await onBlocked(uid); return null; }
      }
    }
    const err = await retry(() => tg("sendMessage", {
      chat_id: Number(uid), text: text.slice(0, 4000), parse_mode: "HTML",
      link_preview_options: { is_disabled: true }, disable_notification: silent, ...markup,
    }));
    if (!err) return sent;
    console.log("не отправилось:", String(err?.message || err));
    if (blocked(err)) await onBlocked(uid);
    return null;
  };
}
