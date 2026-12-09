import { checkSecret, tick, webhookSecret } from "@/lib/bot";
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
    await tg("setWebhook", { url: `https://${host}/api/telegram`, secret_token: webhookSecret(), allowed_updates: ["message"] });
    await tg("setMyCommands", {
      commands: [
        { command: "today", description: "Свет: график на сегодня" },
        { command: "tomorrow", description: "Свет: график на завтра" },
        { command: "status", description: "Что сейчас со светом" },
        { command: "weather", description: "Погода на сегодня" },
        { command: "morning", description: "Утренняя сводка: свет и погода" },
        { command: "my", description: "Мои адреса и очереди" },
        { command: "stop", description: "Отписаться от уведомлений" },
      ],
    });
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
