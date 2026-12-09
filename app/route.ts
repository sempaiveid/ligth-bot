export const dynamic = "force-dynamic";

export function GET() {
  return new Response("Бот «Есть свет? 💡» работает ✅ Пиши боту в Telegram.", { headers: { "content-type": "text/plain; charset=utf-8" } });
}
