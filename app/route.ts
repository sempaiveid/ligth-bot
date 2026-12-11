export const dynamic = "force-dynamic";

export function GET() {
  return new Response("Бот «Є світло? 💡» працює ✅ Пиши боту в Telegram.", { headers: { "content-type": "text/plain; charset=utf-8" } });
}
