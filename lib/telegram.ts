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

export type Sender = (uid: string, text: string, quietAtNight?: boolean) => Promise<boolean>;

/** Отправка с повтором при обрыве сети. Ночью (23–7) напоминания — без звука. */
export function makeSender(onBlocked: (uid: string) => Promise<void>, log: [string, string][] = []): Sender {
  return async (uid, text, quietAtNight = false) => {
    log.push([uid, text]);
    if (!TELEGRAM_TOKEN()) {
      console.log(`→ ${uid}\n${text}\n`);
      return true;
    }
    const h = parts(now()).h;
    const silent = quietAtNight && (h >= 23 || h < 7);
    let err: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await tg("sendMessage", {
          chat_id: Number(uid), text: text.slice(0, 4000), parse_mode: "HTML",
          link_preview_options: { is_disabled: true }, disable_notification: silent,
        });
        return true;
      } catch (e: any) {
        err = e;
        if (e instanceof TelegramError) break; // ответ Telegram — повтор не поможет
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    console.log("не отправилось:", String(err?.message || err));
    if (/blocked|deactivated|chat not found/i.test(String(err?.message))) await onBlocked(uid);
    return false;
  };
}
