import { checkSecret, tick } from "@/lib/bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Vercel Schedules вызывает раз в 15 минут (заголовок Authorization: Bearer CRON_SECRET).
// Вручную: /api/tick?key=CRON_SECRET (&force — обновить график сейчас, &morning — прислать сводку).
export async function GET(req: Request) {
  if (!checkSecret(req)) return Response.json({ ok: false, error: "потрібен ключ" }, { status: 401 });
  const q = new URL(req.url).searchParams;
  try {
    return Response.json(await tick({ force: q.has("force"), morningNow: q.has("morning") }));
  } catch (e: any) {
    console.error("tick:", e);
    return Response.json({ ok: false, error: String(e?.message || e) }, { status: 500 });
  }
}

export const POST = GET;
