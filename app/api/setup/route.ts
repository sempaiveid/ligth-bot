import { BOT_COMMANDS, BOT_DESCRIPTION, BOT_SHORT_DESCRIPTION, checkSecret, tick, webhookSecret } from "@/lib/bot";
import { CRON_SECRET, TELEGRAM_TOKEN } from "@/lib/config";
import { getStore } from "@/lib/store";
import { tg } from "@/lib/telegram";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// Открыть один раз в браузере: /api/setup?key=CRON_SECRET — подключает бота к Telegram и проверяет всё.
export async function GET(req: Request) {
  const lines: string[] = [];
  if (!TELEGRAM_TOKEN()) return text("❌ Нет переменной TELEGRAM_BOT_TOKEN (Vercel → Settings → Environment Variables), потом Redeploy.", 500);
  if (!CRON_SECRET()) return text("❌ Нет переменной CRON_SECRET (любой длинный пароль), потом Redeploy.", 500);
  if (!checkSecret(req)) return text("❌ Открой эту страницу так: /api/setup?key=ТВОЙ_CRON_SECRET", 401);
  try {
    const store = getStore();
    await store.hset("meta", { setup_at: String(Date.now()) });
    lines.push(`✅ База подключена (${store.kind})`);
  } catch (e: any) {
    return text("❌ База: " + (e?.message || e), 500);
  }
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || new URL(req.url).host;
  try {
    await tg("setWebhook", { url: `https://${host}/api/telegram`, secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"] });
    await tg("setMyCommands", { commands: BOT_COMMANDS });
    await tg("setMyDescription", { description: BOT_DESCRIPTION });
    await tg("setMyShortDescription", { short_description: BOT_SHORT_DESCRIPTION });
    const me = await tg("getMe");
    lines.push(`✅ Telegram: @${me.username} получает сообщения через https://${host}/api/telegram`);
  } catch (e: any) {
    return text(lines.concat("❌ Telegram: " + (e?.message || e)).join("\n"), 500);
  }
  try {
    const r: any = await tick({ force: true });
    lines.push(r.error ? `⚠️ Сайт ДТЭК не ответил: ${r.error}` : r.source ? `✅ График ДТЭК получен (${r.source})` :
      "✅ Проверка работает (график загрузится, когда кто-нибудь подпишется)");
  } catch (e: any) {
    lines.push("⚠️ Проверка: " + (e?.message || e));
  }
  lines.push("", "Готово. Напиши боту /start и пришли адрес.");
  return text(lines.join("\n"));
}
