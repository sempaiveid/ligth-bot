import { after } from "next/server";
import { handleWebhook, webhookSecret } from "@/lib/bot";
import { CRON_SECRET } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Telegram присылает сюда каждое сообщение боту. Отвечаем 200 сразу, обрабатываем после.
export async function POST(req: Request) {
  if (!CRON_SECRET() || req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json().catch(() => null);
  if (update) {
    after(async () => {
      try {
        await handleWebhook(update);
      } catch (e) {
        console.error("webhook:", e);
      }
    });
  }
  return new Response("ok");
}
