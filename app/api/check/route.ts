import { checkSecret } from "@/lib/bot";
import { Dtek } from "@/lib/dtek";
import { factDays } from "@/lib/schedule";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Диагностика: /api/check?key=CRON_SECRET — пускает ли сайт ДТЭК этот сервер (без базы и Telegram).
export async function GET(req: Request) {
  if (!checkSecret(req)) return Response.json({ ok: false, error: "нужен ключ" }, { status: 401 });
  const t0 = Date.now();
  const d = new Dtek();
  try {
    const ok = await d.ready();
    let streets = 0;
    if (ok) {
      try { streets = Object.keys(await d.streets()).length; } catch (e: any) { streets = -1; }
    }
    return Response.json({
      ok, source: d.name, error: d.err || null, days: ok ? Object.keys(factDays(d.fact)) : [],
      update: d.fact?.update ?? null, settlements: streets, ms: Date.now() - t0, region: process.env.VERCEL_REGION || null,
    });
  } finally {
    await d.close();
  }
}
