import { BOT_COMMANDS, BOT_DESCRIPTION, BOT_NAME, BOT_SHORT_DESCRIPTION, checkSecret, tick, webhookSecret } from "@/lib/bot";
import { CRON_SECRET, TELEGRAM_TOKEN } from "@/lib/config";
import { getStore } from "@/lib/store";
import { createHash } from "crypto";
import { readFile } from "fs/promises";
import path from "path";
import { tg, tgForm } from "@/lib/telegram";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const text = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// Открыть один раз в браузере: /api/setup?key=CRON_SECRET — подключает бота к Telegram и проверяет всё.
export async function GET(req: Request) {
  const lines: string[] = [];
  if (!TELEGRAM_TOKEN()) return text("❌ Немає змінної TELEGRAM_BOT_TOKEN (Vercel → Settings → Environment Variables), потім Redeploy.", 500);
  if (!CRON_SECRET()) return text("❌ Немає змінної CRON_SECRET (будь-який довгий пароль), потім Redeploy.", 500);
  if (!checkSecret(req)) return text("❌ Відкрий цю сторінку так: /api/setup?key=ТВІЙ_CRON_SECRET", 401);
  try {
    const store = getStore();
    await store.hset("meta", { setup_at: String(Date.now()) });
    lines.push(`✅ База підключена (${store.kind})`);
  } catch (e: any) {
    return text("❌ База: " + (e?.message || e), 500);
  }
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || new URL(req.url).host;
  try {
    await tg("setWebhook", { url: `https://${host}/api/telegram`, secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"] });
    await tg("setMyCommands", { commands: BOT_COMMANDS });
    // владельцу в меню — ещё /admin (статистика); остальные его не видят
    const owner = await getStore().hget("meta", "owner");
    if (owner) {
      await tg("setMyCommands", { commands: [...BOT_COMMANDS, { command: "admin", description: "📈 Статистика (тільки для тебе)" }],
        scope: { type: "chat", chat_id: Number(owner) } });
    }
    await tg("setMyDescription", { description: BOT_DESCRIPTION });
    await tg("setMyShortDescription", { short_description: BOT_SHORT_DESCRIPTION });
    // имя меняем, только если другое (у Telegram на это жёсткий лимит частоты)
    if ((await tg("getMyName"))?.name !== BOT_NAME) {
      await tg("setMyName", { name: BOT_NAME });
      lines.push(`✅ Імʼя бота: ${BOT_NAME}`);
    }
    // аватарка: ставим, только если файл изменился (иначе у бота копились бы одинаковые фото)
    try {
      const av = await readFile(path.join(process.cwd(), "assets", "avatar.jpg"));
      const ver = createHash("sha1").update(av).digest("hex").slice(0, 12);
      const store = getStore();
      if ((await store.hget("meta", "avatar")) !== ver) {
        await tgForm("setMyProfilePhoto", { photo: { type: "static", photo: "attach://avatar" } }, { avatar: av }, "image/jpeg");
        await store.hset("meta", { avatar: ver });
        lines.push("✅ Аватарку бота встановлено");
      }
    } catch (e: any) {
      lines.push("⚠️ Аватарка: " + (e?.message || e));
    }
    const me = await tg("getMe");
    lines.push(`✅ Telegram: @${me.username} отримує повідомлення через https://${host}/api/telegram`);
  } catch (e: any) {
    return text(lines.concat("❌ Telegram: " + (e?.message || e)).join("\n"), 500);
  }
  try {
    const r: any = await tick({ force: true });
    lines.push(r.error ? `⚠️ Сайт ДТЕК не відповів: ${r.error}` : r.source ? `✅ Графік ДТЕК отримано (${r.source})` :
      "✅ Перевірка працює (графік завантажиться, коли хтось підпишеться)");
  } catch (e: any) {
    lines.push("⚠️ Перевірка: " + (e?.message || e));
  }
  lines.push("", "Готово. Напиши боту /start і надішли адресу.");
  return text(lines.join("\n"));
}
