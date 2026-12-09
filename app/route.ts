export const dynamic = "force-dynamic";

export function GET() {
  return new Response("Свет-бот работает ✅ Пиши боту в Telegram.", { headers: { "content-type": "text/plain; charset=utf-8" } });
}
