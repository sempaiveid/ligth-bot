const env = (name: string, def = ""): string => (process.env[name] || "").trim() || def;
const OFF = ["off", "no", "нет", "0", "false"];

export const BASE = env("DTEK_BASE", "https://www.dtek-oem.com.ua").replace(/\/$/, "");
export const DEFAULT_CITY = env("DEFAULT_CITY", "Одеса");
export const LEAD_MIN = Number(env("LEAD_MINUTES", "60"));
export const MORNING_TIME = env("MORNING_TIME", "08:00");
export const MORNING_ON = !OFF.includes(MORNING_TIME.toLowerCase());
export const NOTIFY_ON = !OFF.includes(env("NOTIFY_POWER_ON", "1").toLowerCase());
// Vercel Hobby запускает /api/tick раз в 15 минут с разбросом до 15 минут,
// поэтому напоминания и утреннюю сводку шлём чуть заранее.
export const LOOKAHEAD_MIN = Number(env("LOOKAHEAD_MINUTES", "25"));
export const REFRESH_MIN = Number(env("REFRESH_MINUTES", "4")); // не чаще — грузить сайт ДТЭК
export const FAIL_ALERT_AFTER = Number(env("FAIL_ALERT_AFTER", "4"));
export const MAX_SUBS = 5;
export const ON_GRACE_MIN = 60;
export const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const TELEGRAM_TOKEN = () => env("TELEGRAM_BOT_TOKEN");
export const CRON_SECRET = () => env("CRON_SECRET");
export const WEATHER_LAT = env("WEATHER_LAT");
export const WEATHER_LON = env("WEATHER_LON");
