#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Свет-бот: следит за графиком отключений ДТЭК Одесские электросети (dtek-oem.com.ua)
и присылает уведомления в Telegram.

  python bot.py            одна проверка (так его запускает GitHub Actions)
  python bot.py --loop     работать постоянно (свой компьютер / сервер)
  python bot.py --dry-run  ничего не отправлять, печатать сообщения в консоль

Настройки задаются переменными окружения, см. README.md.
Зависимостей нет (только стандартная библиотека Python 3.9+). Если сайт ДТЭК
не отдаёт данные обычному запросу, бот сам поставит Playwright и откроет сайт
в headless-браузере.
"""
from __future__ import annotations

import argparse
import datetime as dt
import difflib
import hashlib
import html
import http.cookiejar
import importlib
import json
import os
import re
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/Kyiv")


def env(name: str, default: str = "") -> str:
    v = os.environ.get(name)
    return v.strip() if v and v.strip() else default


BASE = env("DTEK_BASE", "https://www.dtek-oem.com.ua").rstrip("/")
LEAD_MIN = int(env("LEAD_MINUTES", "60"))
SLEEP_WINDOW = int(env("SLEEP_WINDOW", "0"))
FAIL_ALERT_AFTER = int(env("FAIL_ALERT_AFTER", "6"))
STATE_FILE = env("STATE_FILE", "state/state.json")
MIRROR_URL = env("MIRROR_URL", "")
MORNING_TIME = env("MORNING_TIME", "08:00")  # «off» — выключить утреннюю сводку
RESOLVE_RETRY_HOURS = 6
RESOLVER_VERSION = 2  # при изменении логики поиска адреса — сразу пробуем заново
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

DRY_RUN = False
NOW_OVERRIDE: dt.datetime | None = None  # для тестов


def now() -> dt.datetime:
    return NOW_OVERRIDE or dt.datetime.now(TZ)


def log(*a) -> None:
    # В логи (они публичны в открытом репозитории) адреса не пишем.
    print(*a, file=sys.stderr, flush=True)


class SourceError(Exception):
    """Не удалось получить данные с сайта."""


class Blocked(SourceError):
    """Сайт не отдал данные (защита от ботов, пустая страница)."""


class AddressError(Exception):
    """Адрес не найден в базе ДТЭК."""


# --------------------------------------------------------------------------
# Разбор страницы ДТЭК
# --------------------------------------------------------------------------

def extract_js_object(page: str, name: str):
    """Достаёт JSON из `DisconSchedule.<name> = {...}` во встроенном скрипте."""
    marker = f"DisconSchedule.{name}"
    i = page.find(marker)
    while i != -1:
        j = i + len(marker)
        while j < len(page) and page[j].isspace():
            j += 1
        if j < len(page) and page[j] == "=" and page[j + 1:j + 2] != "=":
            j += 1
            while j < len(page) and page[j].isspace():
                j += 1
            try:
                obj, _ = json.JSONDecoder().raw_decode(page, j)
                return obj
            except ValueError:
                pass
        i = page.find(marker, i + 1)
    return None


def find_csrf(page: str) -> str:
    for rx in (r'name="csrf-token"\s+content="([^"]*)"',
               r'content="([^"]*)"\s+name="csrf-token"'):
        m = re.search(rx, page)
        if m:
            return m.group(1)
    return ""


def parse_ajax(txt: str) -> dict:
    try:
        obj = json.loads(txt)
    except ValueError:
        raise Blocked("ajax вернул не JSON")
    if not isinstance(obj, dict) or obj.get("result") not in (True, 1, "true"):
        res = obj.get("result") if isinstance(obj, dict) else "?"
        raise SourceError(f"ajax result={res}")
    return obj


def check_fact(fact, page: str = ""):
    if isinstance(fact, dict) and isinstance(fact.get("data"), dict):
        return fact
    hint = " (защита от ботов)" if "incapsula" in page.lower() or "captcha" in page.lower() else ""
    raise Blocked("на странице нет DisconSchedule.fact" + hint)


# --------------------------------------------------------------------------
# Источники данных
# --------------------------------------------------------------------------

AJAX_HEADERS = {
    "X-Requested-With": "XMLHttpRequest",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
}


class HttpSource:
    """Обычные HTTP-запросы (быстро, без браузера)."""
    name = "сайт ДТЭК"

    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.csrf = ""

    def _req(self, url: str, fields=None, headers=None) -> str:
        h = {"User-Agent": UA,
             "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
             "Accept-Language": "uk-UA,uk;q=0.9,en;q=0.8"}
        h.update(headers or {})
        body = urllib.parse.urlencode(fields).encode() if fields is not None else None
        req = urllib.request.Request(url, data=body, headers=h)
        try:
            with self.opener.open(req, timeout=30) as r:
                return r.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise SourceError(f"{type(e).__name__}: {e}")

    def load(self) -> dict:
        page = self._req(BASE + "/ua/shutdowns")
        fact = check_fact(extract_js_object(page, "fact"), page)
        self.csrf = find_csrf(page)
        return fact

    def ajax(self, fields) -> dict:
        h = dict(AJAX_HEADERS, **{"X-CSRF-Token": self.csrf,
                                  "Referer": BASE + "/ua/shutdowns", "Origin": BASE})
        return parse_ajax(self._req(BASE + "/ua/ajax", fields, h))

    def close(self):
        pass


def ensure_playwright():
    try:
        importlib.import_module("playwright.sync_api")
    except ImportError:
        log("ставлю playwright…")
        cmd = [sys.executable, "-m", "pip", "install", "--quiet", "playwright"]
        if subprocess.run(cmd).returncode != 0:
            subprocess.run(cmd + ["--break-system-packages"], check=True)
        importlib.invalidate_caches()
    inst = [sys.executable, "-m", "playwright", "install", "chromium"]
    if env("GITHUB_ACTIONS") == "true":
        inst.insert(4, "--with-deps")
    subprocess.run(inst, check=True, stdout=subprocess.DEVNULL)


JS_AJAX = """async ([url, body, token]) => {
  const r = await fetch(url, {method: 'POST', credentials: 'same-origin', body,
    headers: {'X-CSRF-Token': token, 'X-Requested-With': 'XMLHttpRequest',
              'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'}});
  return await r.text();
}"""


class BrowserSource:
    """Headless Chromium — если сайт не отдаёт данные обычным запросам."""
    name = "сайт ДТЭК (браузер)"

    def __init__(self):
        self.pw = self.browser = self.page = None
        self.csrf = ""

    def load(self) -> dict:
        ensure_playwright()
        from playwright.sync_api import sync_playwright
        self.pw = sync_playwright().start()
        self.browser = self.pw.chromium.launch(
            headless=True, args=["--disable-blink-features=AutomationControlled"])
        ctx = self.browser.new_context(user_agent=UA, locale="uk-UA", timezone_id="Europe/Kyiv")
        self.page = ctx.new_page()
        self.page.goto(BASE + "/ua/shutdowns", wait_until="domcontentloaded", timeout=90_000)
        fact, page = None, ""
        for _ in range(30):  # ждём, пока пройдёт проверка «вы не бот»
            try:
                page = self.page.content()
                fact = extract_js_object(page, "fact")
                if not fact:
                    fact = self.page.evaluate(
                        "() => (typeof DisconSchedule !== 'undefined' && DisconSchedule.fact) || null")
            except Exception:
                fact = None
            if isinstance(fact, dict) and fact.get("data"):
                break
            self.page.wait_for_timeout(2000)
        fact = check_fact(fact, page)
        self.csrf = find_csrf(page) or self.page.evaluate(
            "() => (document.querySelector('meta[name=\"csrf-token\"]') || {}).content || ''")
        return fact

    def ajax(self, fields) -> dict:
        try:
            txt = self.page.evaluate(JS_AJAX, [BASE + "/ua/ajax", urllib.parse.urlencode(fields), self.csrf])
        except Exception as e:
            raise SourceError(f"ajax в браузере: {e}")
        return parse_ajax(txt)

    def close(self):
        for fn in (lambda: self.browser and self.browser.close(), lambda: self.pw and self.pw.stop()):
            try:
                fn()
            except Exception:
                pass


def fetch_mirror() -> dict:
    req = urllib.request.Request(MIRROR_URL, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        obj = json.loads(r.read().decode("utf-8"))
    fact = obj.get("fact") if isinstance(obj, dict) else None
    return check_fact(fact)


# --------------------------------------------------------------------------
# Поиск адреса и очереди
# --------------------------------------------------------------------------

RU2UA = str.maketrans({"ы": "и", "э": "е", "ё": "е", "ъ": "", "’": "", "'": "", "ʼ": "", "`": ""})
CITY_WORDS = {"м", "місто", "город", "г", "с", "село", "смт", "с-ще", "селище", "сщ", "сел"}
STREET_WORDS = {"вул", "вулиця", "улица", "ул", "пров", "провулок", "переулок", "пер", "просп",
                "проспект", "пр-т", "бульв", "бульвар", "б-р", "пл", "площа", "площадь", "узвіз",
                "спуск", "тупик", "туп", "проїзд", "проезд", "дорога", "шосе", "шоссе", "набережна",
                "наб", "алея", "мкр", "мікрорайон", "ж/м", "масив", "квартал", "кв-л"}
HOUSE_LAT = str.maketrans({"a": "а", "b": "б", "v": "в", "g": "г", "d": "д", "e": "е", "c": "с",
                           "k": "к", "o": "о", "p": "р", "x": "х"})


def _norm(s: str, drop: set) -> str:
    s = str(s).lower().translate(RU2UA)
    s = re.sub(r"\(.*?\)", " ", s)
    toks = [t for t in re.split(r"[\s.,]+", s) if t and t not in drop]
    return " ".join(toks)


def norm_city(s):
    return _norm(s, CITY_WORDS)


def norm_street(s):
    return _norm(s, STREET_WORDS)


def norm_house(s: str) -> str:
    s = re.sub(r"[\s\-–_]", "", str(s).lower().translate(HOUSE_LAT))
    # ДТЭК пишет литеру через слэш: «1/А» == «1а» (но «1/1» ≠ «11»)
    return re.sub(r"(?<=\d)[/\\](?=[^\d/\\])", "", s)


def best_match(query: str, candidates, normf) -> list:
    q = normf(query)
    normed = {c: normf(c) for c in candidates}
    exact = [c for c, n in normed.items() if n == q]
    if exact:
        return exact
    words = [c for c, n in normed.items() if q and (q in n.split() or set(q.split()) <= set(n.split()))]
    if words:
        return words
    scored = sorted(((difflib.SequenceMatcher(None, q, n).ratio(), c) for c, n in normed.items()),
                    key=lambda x: -x[0])
    return [c for s, c in scored if s >= 0.82][:3]


def suggestions(query: str, candidates, normf, n=5) -> str:
    q = normf(query)
    scored = sorted(((difflib.SequenceMatcher(None, q, normf(c)).ratio(), c) for c in candidates),
                    key=lambda x: -x[0])
    return ", ".join(c for _, c in scored[:n])


def match_house(q: str, houses: dict):
    nq = norm_house(q)
    for k in houses:
        if norm_house(k) == nq:
            return k
    pref = [k for k in houses if norm_house(k).startswith(nq)
            and not norm_house(k)[len(nq):len(nq) + 1].isalnum()]
    return pref[0] if len(pref) == 1 else None


def get_houses(src, city: str, street: str) -> dict:
    resp = src.ajax([("method", "getHomeNum"),
                     ("data[0][name]", "city"), ("data[0][value]", city),
                     ("data[1][name]", "street"), ("data[1][value]", street),
                     ("data[2][name]", "house_num"), ("data[2][value]", "")])
    data = resp.get("data")
    if not isinstance(data, dict):
        raise SourceError("getHomeNum: нет data")
    return {k: v for k, v in data.items() if k != "-" and isinstance(v, dict)}


def resolve_address(src, a: dict, cache: dict) -> dict:
    streets = src.ajax([("method", "getStreets")]).get("streets")
    if not isinstance(streets, dict) or not streets:
        raise SourceError("getStreets: пустой список")
    cities = best_match(a["city"], list(streets), norm_city)
    if not cities:
        raise AddressError(f"Не нашёл населённый пункт «{a['city']}». Похожие: "
                           + suggestions(a["city"], streets, norm_city))
    for c in cities:
        lst = streets[c]
        lst = list(lst.values()) if isinstance(lst, dict) else list(lst or [])
        m = best_match(a["street"], [s for s in lst if isinstance(s, str)], norm_street)
        if m:
            city, street = c, m[0]
            break
    else:
        lst = streets[cities[0]]
        lst = list(lst.values()) if isinstance(lst, dict) else list(lst or [])
        raise AddressError(f"Не нашёл улицу «{a['street']}» в «{cities[0]}». Похожие: "
                           + suggestions(a["street"], lst, norm_street))
    if (city, street) not in cache:
        cache[(city, street)] = get_houses(src, city, street)
    houses = cache[(city, street)]
    house = match_house(a["house"], houses)
    if not house:
        some = ", ".join(sorted(houses, key=lambda x: (len(x), x))[:40])
        raise AddressError(f"Нет дома «{a['house']}» на «{street}» ({city}). В базе есть: {some}")
    return {"city": city, "street": street, "house": house}


def house_info(rec: dict) -> dict:
    reasons = rec.get("sub_type_reason") or []
    if isinstance(reasons, str):
        reasons = [reasons]
    return {"groups": [norm_group(r) for r in reasons if isinstance(r, str) and r.strip()],
            "sub_type": str(rec.get("sub_type") or "").strip(),
            "start": str(rec.get("start_date") or "").strip(),
            "end": str(rec.get("end_date") or "").strip()}


def lookup_home(src, a: dict, st: dict, cache: dict) -> dict:
    res = st.get("resolved")
    if not res:
        if st.get("err") and st.get("err_at") and st.get("err_v") == RESOLVER_VERSION:
            if now() - dt.datetime.fromisoformat(st["err_at"]) < dt.timedelta(hours=RESOLVE_RETRY_HOURS):
                raise AddressError(st["err"])
        try:
            res = resolve_address(src, a, cache)
        except AddressError:
            st["err_at"] = now().isoformat()
            st["err_v"] = RESOLVER_VERSION
            raise
        st["resolved"] = res
    key = (res["city"], res["street"])
    if key not in cache:
        cache[key] = get_houses(src, *key)
    rec = cache[key].get(res["house"])
    if rec is None:
        st.pop("resolved", None)
        raise AddressError("Дом пропал из базы ДТЭК — поищу адрес заново при следующей проверке.")
    info = house_info(rec)
    info["resolved"] = res
    return info


def lookup_all(src, addresses, state) -> dict:
    homes, cache = {}, {}
    for a in addresses:
        st = state["addr"].setdefault(a["id"], {})
        try:
            homes[a["id"]] = lookup_home(src, a, st, cache)
        except AddressError as e:
            homes[a["id"]] = {"error": str(e)}
        except SourceError:
            if st.get("group") or a.get("group"):
                homes[a["id"]] = {}  # очередь уже знаем — обойдёмся без свежей информации по дому
            else:
                raise
    return homes


def fetch_all(addresses, state):
    errors = []
    for cls in (HttpSource, BrowserSource):
        src = None
        try:
            src = cls()
            fact = src.load()
            homes = lookup_all(src, addresses, state)
            return fact, homes, cls.name, None
        except Exception as e:
            msg = f"{cls.__name__}: {type(e).__name__}: {str(e)[:200]}"
            errors.append(msg)
            log(msg)
        finally:
            if src:
                src.close()
    if MIRROR_URL:
        try:
            return fetch_mirror(), {}, "зеркало", None
        except Exception as e:
            errors.append(f"mirror: {e}")
    return None, {}, None, "; ".join(errors)


# --------------------------------------------------------------------------
# График
# --------------------------------------------------------------------------

# Каждый час — два получаса: '1' свет есть, '0' света нет, '?' возможно отключение
HOUR = {"yes": "11", "no": "00", "first": "01", "second": "10",
        "maybe": "??", "mfirst": "?1", "msecond": "1?"}
WD = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"]


def norm_group(g: str) -> str:
    m = re.search(r"(\d+(?:\.\d+)?)", str(g))
    return f"GPV{m.group(1)}" if m else str(g).strip()


def show_group(g: str) -> str:
    return str(g).replace("GPV", "")


def fact_days(fact: dict) -> dict:
    out = {}
    for k, day in (fact.get("data") or {}).items():
        try:
            ts = int(k)
        except (TypeError, ValueError):
            continue
        if isinstance(day, dict):
            d = dt.datetime.fromtimestamp(ts + 3 * 3600, TZ).date()  # ключ = полночь по Киеву
            out[d.isoformat()] = day
    return out


def day_slots(day: dict, group: str):
    g = day.get(group)
    if not isinstance(g, dict):
        return None
    return "".join(HOUR.get(str(g.get(str(h), "yes")).lower(), "??") for h in range(1, 25))


def intervals(slots: str):
    res, i = [], 0
    while i < len(slots):
        j = i
        while j < len(slots) and slots[j] == slots[i]:
            j += 1
        if slots[i] in "0?":
            res.append((i, j, slots[i]))
        i = j
    return res


def t_idx(i: int) -> str:
    return f"{i // 2:02d}:{30 * (i % 2):02d}"


def fmt_dur(minutes: float) -> str:
    h, m = divmod(int(round(minutes)), 60)
    if h and m == 30:
        return f"{h},5 ч"
    if h and m:
        return f"{h} ч {m} мин"
    return f"{h} ч" if h else f"{m} мин"


def day_title(d: dt.date, today: dt.date) -> str:
    rel = {0: "Сегодня", 1: "Завтра"}.get((d - today).days)
    base = f"{WD[d.weekday()]} {d:%d.%m}"
    return f"{rel}, {base}" if rel else base


def rel_day(d: dt.date, today: dt.date) -> str:
    return {0: "сегодня", 1: "завтра"}.get((d - today).days) or f"{WD[d.weekday()]} {d:%d.%m}"


def fmt_day(slots, d: dt.date, today: dt.date) -> str:
    lines = [f"<b>{day_title(d, today)}</b>"]
    if slots is None:
        return lines[0] + "\nнет данных"
    ivs = intervals(slots)
    off = sum(e - s for s, e, k in ivs if k == "0") * 30
    if not off:
        lines.append("🟢 Отключений нет")
    for s, e, k in ivs:
        if k == "0":
            lines.append(f"🔴 {t_idx(s)}–{t_idx(e)} · {fmt_dur((e - s) * 30)}")
        else:
            lines.append(f"🟡 {t_idx(s)}–{t_idx(e)} · возможно")
    if off:
        lines.append(f"Без света: {fmt_dur(off)}")
    return "\n".join(lines)


def short_day(slots: str) -> str:
    ivs = [f"{t_idx(s)}–{t_idx(e)}" for s, e, k in intervals(slots) if k == "0"]
    return ", ".join(ivs) or "без отключений"


def timeline(sched: dict) -> list:
    """Интервалы (начало, конец, тип) с реальными датами, склеенные через полночь."""
    res = []
    for d_iso in sorted(sched):
        slots = sched[d_iso]
        if not slots:
            continue
        d = dt.date.fromisoformat(d_iso)
        midnight = dt.datetime(d.year, d.month, d.day, tzinfo=TZ)
        for i, c in enumerate(slots):
            s = midnight + dt.timedelta(minutes=30 * i)
            e = s + dt.timedelta(minutes=30)
            if res and res[-1][2] == c and res[-1][1] == s:
                res[-1] = (res[-1][0], e, c)
            else:
                res.append((s, e, c))
    return [r for r in res if r[2] in "0?"]


def fmt_end(e: dt.datetime, ref: dt.date) -> str:
    days = (e.date() - ref).days
    if days == 1 and e.hour == 0 and e.minute == 0:
        return "24:00"
    return f"{e:%H:%M}" + (" (завтра)" if days >= 1 else "")


def is_unscheduled(sub_type: str) -> bool:
    s = sub_type.lower()
    return any(w in s for w in ("екстрен", "аварі", "планов", "ремонт", "экстрен", "авари"))


# --------------------------------------------------------------------------
# Погода (Open-Meteo, без ключа)
# --------------------------------------------------------------------------

WMO = {0: ("☀️", "ясно"), 1: ("🌤", "в основном ясно"), 2: ("⛅", "переменная облачность"),
       3: ("☁️", "пасмурно"), 45: ("🌫", "туман"), 48: ("🌫", "туман с изморозью"),
       51: ("🌦", "слабая морось"), 53: ("🌦", "морось"), 55: ("🌧", "сильная морось"),
       56: ("🌧", "ледяная морось"), 57: ("🌧", "ледяная морось"), 61: ("🌦", "небольшой дождь"),
       63: ("🌧", "дождь"), 65: ("🌧", "сильный дождь"), 66: ("🌧", "ледяной дождь"),
       67: ("🌧", "сильный ледяной дождь"), 71: ("🌨", "небольшой снег"), 73: ("🌨", "снег"),
       75: ("❄️", "сильный снег"), 77: ("🌨", "снежная крупа"), 80: ("🌦", "кратковременный дождь"),
       81: ("🌧", "ливни"), 82: ("⛈", "сильные ливни"), 85: ("🌨", "снегопад"),
       86: ("❄️", "сильный снегопад"), 95: ("⛈", "гроза"), 96: ("⛈", "гроза с градом"),
       99: ("⛈", "сильная гроза с градом")}
WD_FULL = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"]
MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа",
          "сентября", "октября", "ноября", "декабря"]
ODESA = (46.4825, 30.7233, "Одеса")


def http_json(url: str, params: dict):
    req = urllib.request.Request(url + "?" + urllib.parse.urlencode(params), headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8"))


def weather_place(addresses, state):
    lat, lon = env("WEATHER_LAT"), env("WEATHER_LON")
    if lat and lon:
        return float(lat), float(lon), env("WEATHER_PLACE")
    if state.get("geo"):
        return tuple(state["geo"])
    city = norm_city(addresses[0]["city"]) if addresses else ""
    geo = ODESA
    try:
        res = http_json("https://geocoding-api.open-meteo.com/v1/search",
                        {"name": city, "count": 20, "language": "uk", "countryCode": "UA"}).get("results") or []
        res.sort(key=lambda r: ("одес" not in str(r.get("admin1", "")).lower(), -(r.get("population") or 0)))
        if res:
            geo = (res[0]["latitude"], res[0]["longitude"], res[0].get("name") or city)
    except Exception as e:
        log(f"геокодер: {e}")
        return ODESA
    state["geo"] = list(geo)
    return geo


def fmt_temp(x) -> str:
    v = int(round(float(x)))
    return f"+{v}°" if v > 0 else (f"−{-v}°" if v < 0 else "0°")


def weather_text(addresses, state, day: dt.date, from_hour: int = 0) -> str:
    lat, lon, place = weather_place(addresses, state)
    try:
        w = http_json("https://api.open-meteo.com/v1/forecast", {
            "latitude": lat, "longitude": lon, "timezone": "Europe/Kyiv", "wind_speed_unit": "ms",
            "start_date": day.isoformat(), "end_date": day.isoformat(),
            "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,"
                     "precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset",
            "hourly": "temperature_2m,precipitation_probability,weather_code"})
    except Exception as e:
        log(f"погода: {e}")
        return "🌡 Погоду получить не удалось."
    d = {k: (v[0] if isinstance(v, list) and v else None) for k, v in (w.get("daily") or {}).items()}
    hr = w.get("hourly") or {}
    by_hour = {}
    for i, ts in enumerate(hr.get("time") or []):
        try:
            by_hour[int(ts[11:13])] = {k: (hr[k][i] if i < len(hr.get(k) or []) else None)
                                       for k in ("temperature_2m", "precipitation_probability")}
        except (ValueError, TypeError):
            pass
    emoji, desc = WMO.get(d.get("weather_code"), ("🌡", "—"))
    lines = [f"{emoji} <b>Погода</b>" + (f" · {html.escape(str(place))}" if place else "") + f": {desc}"]
    if d.get("temperature_2m_min") is not None and d.get("temperature_2m_max") is not None:
        line = f"🌡 от {fmt_temp(d['temperature_2m_min'])} до {fmt_temp(d['temperature_2m_max'])}"
        parts = [f"{name} {fmt_temp(by_hour[h]['temperature_2m'])}" for name, h in
                 (("утром", 8), ("днём", 14), ("вечером", 20))
                 if by_hour.get(h, {}).get("temperature_2m") is not None]
        lines.append(line + (" · " + ", ".join(parts) if parts else ""))
    prob, rain = d.get("precipitation_probability_max"), d.get("precipitation_sum")
    if (prob or 0) >= 30 or (rain or 0) >= 0.5:
        wet = [h for h in range(from_hour, 24) if (by_hour.get(h, {}).get("precipitation_probability") or 0) >= 50]
        spans, i = [], 0
        while i < len(wet):
            j = i
            while j + 1 < len(wet) and wet[j + 1] == wet[j] + 1:
                j += 1
            spans.append(f"{wet[i]:02d}:00–{wet[j] + 1:02d}:00")
            i = j + 1
        txt = f"☔ Осадки: вероятность {prob or 0}%"
        if rain:
            txt += f", {rain:.1f} мм".replace(".", ",")
        if spans:
            txt += " · скорее всего " + ", ".join(spans[:3])
        lines.append(txt)
    if d.get("wind_speed_10m_max") is not None:
        wind = f"💨 Ветер до {round(d['wind_speed_10m_max'])} м/с"
        if d.get("wind_gusts_10m_max"):
            wind += f", порывы до {round(d['wind_gusts_10m_max'])}"
        lines.append(wind)
    if d.get("sunrise") and d.get("sunset"):
        lines.append(f"🌅 {d['sunrise'][11:16]} · 🌇 {d['sunset'][11:16]}")
    return "\n".join(lines)


def morning_text(addresses, state, t: dt.datetime) -> str:
    today = t.date()
    out = [f"☀️ <b>Доброе утро!</b> {WD_FULL[today.weekday()]}, {today.day} {MONTHS[today.month - 1]}"]
    for a in addresses:
        st = state["addr"].get(a["id"], {})
        slots = state["sched"].get(a["id"], {}).get(today.isoformat())
        head = (f"💡 <b>Свет</b>" + (f" · {html.escape(a['label'])}" if len(addresses) > 1 else "")
                + (f" · очередь {show_group(st['group'])}" if st.get("group") else ""))
        body = (fmt_day(slots, today, today).split("\n", 1)[1] if slots
                else "ДТЭК пока не опубликовал график на сегодня")
        nxt = [x for x in timeline(state["sched"].get(a["id"], {})) if x[2] == "0" and x[0] <= t < x[1]]
        if nxt:
            body = f"Сейчас света нет до {fmt_end(nxt[0][1], today)}\n" + body
        if st.get("home") and is_unscheduled(st["home"].split("|")[0]):
            body += f"\n⚡ {html.escape(st['home'].replace('|', ' '))}"
        out.append(f"{head}\n{body}")
    out.append(weather_text(addresses, state, today, from_hour=t.hour))
    return "\n\n".join(out)


def morning_due(state, t: dt.datetime):
    if MORNING_TIME.lower() in ("off", "no", "нет", "0", "false"):
        return None
    try:
        hh, mm = (int(x) for x in MORNING_TIME.split(":"))
    except ValueError:
        return None
    due = t.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if state.get("morning_sent") == t.date().isoformat() or t > due + dt.timedelta(hours=3):
        return None
    return due


# --------------------------------------------------------------------------
# Состояние
# --------------------------------------------------------------------------

def load_state() -> dict:
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    for k, v in (("addr", {}), ("sched", {}), ("reminded", {}), ("fail", 0), ("tg_offset", 0)):
        st.setdefault(k, v)
    return st


def save_state(state: dict) -> None:
    os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE_FILE)


def parse_addresses(text: str) -> list:
    """Строки вида «Метка; населённый пункт; улица; дом[; очередь]»."""
    out = []
    for raw in text.replace("\\n", "\n").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in re.split(r"[;|]", line)]
        if len(parts) == 3:
            parts = [f"{parts[1]} {parts[2]}"] + parts
        if len(parts) < 4:
            log("Пропускаю строку адреса: нужно «Метка; город; улица; дом»")
            continue
        label, city, street, house = parts[:4]
        group = norm_group(parts[4]) if len(parts) > 4 and parts[4] else ""
        aid = hashlib.sha1(f"{city}|{street}|{house}".lower().encode()).hexdigest()[:10]
        out.append({"id": aid, "label": label or f"{street} {house}", "city": city,
                    "street": street, "house": house, "group": group})
    return out


# --------------------------------------------------------------------------
# Telegram
# --------------------------------------------------------------------------

class Telegram:
    def __init__(self, token: str):
        self.base = f"https://api.telegram.org/bot{token}/"

    def call(self, method: str, **params):
        req = urllib.request.Request(self.base + method, data=json.dumps(params).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                obj = json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            try:
                obj = json.loads(e.read().decode())
            except ValueError:
                raise RuntimeError(f"Telegram {method}: HTTP {e.code}")
        if not obj.get("ok"):
            raise RuntimeError(f"Telegram {method}: {obj.get('description')}")
        return obj["result"]


class Outbox:
    """Рассылка всем подписчикам (state["chats"]) или ответ в один чат."""

    def __init__(self, tg, state):
        self.tg, self.state = tg, state
        self.sent = []  # (chat_id, text)

    def send_to(self, chat_id, text: str, quiet_at_night: bool = False) -> bool:
        self.sent.append((chat_id, text))
        if DRY_RUN or not self.tg:
            print(f"\n----- сообщение → {chat_id} -----\n" + text, flush=True)
            return True
        silent = quiet_at_night and (now().hour >= 23 or now().hour < 7)  # ночью без звука
        try:
            self.tg.call("sendMessage", chat_id=chat_id, text=text[:4000], parse_mode="HTML",
                         disable_web_page_preview=True, disable_notification=silent)
            return True
        except Exception as e:
            log(f"не отправилось: {e}")
            if "blocked" in str(e).lower() or "deactivated" in str(e).lower():
                remove_chat(self.state, chat_id)  # человек заблокировал бота
            return False

    def send(self, text: str, quiet_at_night: bool = False) -> bool:
        ok = False
        for cid in list(self.state.get("chats", [])):
            ok = self.send_to(cid, text, quiet_at_night) or ok
        return ok


def get_updates(tg, state) -> list:
    if not tg:
        return []
    try:
        ups = tg.call("getUpdates", offset=state.get("tg_offset", 0), timeout=0,
                      allowed_updates=["message"])
    except Exception as e:
        log(f"getUpdates: {e}")
        return []
    if ups:
        state["tg_offset"] = ups[-1]["update_id"] + 1
    return ups


def remove_chat(state, chat_id) -> None:
    state["chats"] = [c for c in state.get("chats", []) if c != chat_id]
    state.setdefault("names", {}).pop(str(chat_id), None)


def person_name(chat: dict) -> str:
    name = " ".join(x for x in (chat.get("first_name"), chat.get("last_name")) if x) or "без имени"
    return name + (f" (@{chat['username']})" if chat.get("username") else "")


def resolve_chats(state, updates):
    """Подписчики = все, кто нажал Start у бота. Возвращает новых: [(chat_id, имя)]."""
    chats = state.setdefault("chats", [])
    names = state.setdefault("names", {})
    if state.get("chat_id") and state["chat_id"] not in chats:  # старый формат: один чат
        chats.insert(0, state.pop("chat_id"))
    for cid in re.split(r"[,\s]+", env("TELEGRAM_CHAT_ID")):
        if cid.lstrip("-").isdigit() and int(cid) not in chats:
            chats.append(int(cid))
    new = []
    for u in updates:
        msg = u.get("message") or {}
        chat = msg.get("chat") or {}
        text = (msg.get("text") or "").strip().lower()
        cid = chat.get("id")
        if chat.get("type") != "private" or not cid:
            continue
        if text.startswith("/stop") and cid in chats:
            remove_chat(state, cid)
            new.append((cid, None))  # None = отписался
        elif cid not in chats and (text.startswith("/start") or not chats):
            chats.append(cid)
            names[str(cid)] = person_name(chat)
            new.append((cid, names[str(cid)]))
            log("новый подписчик")
    return new


# --------------------------------------------------------------------------
# Логика уведомлений
# --------------------------------------------------------------------------

def addr_line(a: dict, st: dict) -> str:
    g = st.get("group")
    return f"🏠 {html.escape(a['label'])}" + (f" · очередь <b>{show_group(g)}</b>" if g else "")


def full_schedule(aid: str, state: dict, today: dt.date) -> str:
    sched = state["sched"].get(aid, {})
    days = [d for d in sorted(sched) if dt.date.fromisoformat(d) >= today]
    if not days:
        return "Графика пока нет."
    return "\n\n".join(fmt_day(sched[d], dt.date.fromisoformat(d), today) for d in days)


def process(fact: dict, homes: dict, addresses: list, state: dict, today: dt.date) -> list:
    msgs = []
    days = fact_days(fact)
    upd = str(fact.get("update") or "").strip()
    upd_line = f"\n<i>ДТЭК обновил: {html.escape(upd)}</i>" if upd else ""
    for a in addresses:
        aid = a["id"]
        st = state["addr"].setdefault(aid, {})
        h = homes.get(aid) or {}

        if h.get("error"):
            if st.get("err") != h["error"]:
                msgs.append(f"❗ <b>{html.escape(a['label'])}</b>: {html.escape(h['error'])}\n"
                            "Проверь адрес в секрете ADDRESSES (можно указать очередь вручную пятым полем).")
            st["err"] = h["error"]
        elif "groups" in h:
            st.pop("err", None)
            st.pop("err_at", None)

        group = a.get("group") or (h.get("groups") or [None])[0] or st.get("group")
        if "groups" in h and not h["groups"] and not a.get("group"):
            if not st.get("nogroup"):
                msgs.append(f"ℹ️ {html.escape(a['label'])}: ДТЭК не относит этот дом ни к одной очереди "
                            "(похоже, его не отключают по графику). Сообщу, если это изменится.")
                st["nogroup"] = True
            group = None
        elif h.get("groups"):
            st.pop("nogroup", None)
        if not group:
            continue

        old_group = st.get("group")
        group_changed = bool(old_group and old_group != group)
        st["group"] = group
        sched = state["sched"].setdefault(aid, {})
        if group_changed:
            sched.clear()

        changes = []
        for d_iso, day in sorted(days.items()):
            d = dt.date.fromisoformat(d_iso)
            if d < today:
                continue
            slots = day_slots(day, group)
            if slots is None:
                continue
            old = sched.get(d_iso)
            sched[d_iso] = slots
            if old != slots:
                changes.append((d, old, slots))

        if not st.get("init") or group_changed:
            res = st.get("resolved") or h.get("resolved")
            where = (f"\n📍 {html.escape(res['city'])}, {html.escape(res['street'])}, {html.escape(res['house'])}"
                     if res else "")
            if group_changed:
                head = f"🔀 <b>Очередь изменилась: {show_group(old_group)} → {show_group(group)}</b>"
            else:
                head = ("✅ <b>Свет-бот запущен</b>\n"
                        f"Предупрежу за {fmt_dur(LEAD_MIN)} до отключения, напишу, когда ДТЭК изменит график"
                        + (" и когда по графику включат свет." if NOTIFY_ON else ".")
                        + (f" Каждое утро в {MORNING_TIME} — сводка: свет и погода на день."
                           if MORNING_TIME.lower() not in ("off", "no", "нет", "0", "false") else ""))
            msgs.append(f"{head}\n{addr_line(a, st)}{where}\n\n{full_schedule(aid, state, today)}{upd_line}"
                        + ("" if st.get("init") else "\n\n" + HELP))
            st["init"] = True
        else:
            for d, old, slots in changes:
                if old is None:
                    head = "📅 <b>График на завтра</b>" if d == today + dt.timedelta(days=1) else "📅 <b>Новый график</b>"
                    tail = ""
                else:
                    head = "🔄 <b>Изменился график</b>"
                    tail = f"\n<i>было: {short_day(old)}</i>"
                msgs.append(f"{head}\n{addr_line(a, st)}\n\n{fmt_day(slots, d, today)}{tail}{upd_line}")

        if "sub_type" in h:  # текущее отключение по адресу (в т.ч. аварийное, которого нет в графике)
            sig = "|".join([h["sub_type"], h["start"], h["end"]]) if h["sub_type"] else ""
            prev = st.get("home", "")
            if sig != prev:
                if sig and is_unscheduled(h["sub_type"]):
                    when = " ".join(x for x in (f"с {h['start']}" if h["start"] else "",
                                                f"до {h['end']}" if h["end"] else "") if x)
                    msgs.append(f"⚡ <b>{html.escape(h['sub_type'])}</b>\n{addr_line(a, st)}"
                                + (f"\n{html.escape(when)} (ориентировочно)" if when else ""))
                elif not sig and prev and is_unscheduled(prev.split("|")[0]):
                    msgs.append(f"💡 ДТЭК больше не показывает внеплановое отключение по адресу.\n{addr_line(a, st)}")
                st["home"] = sig

    # чистим старое
    keep_from = (today - dt.timedelta(days=1)).isoformat()
    for sched in state["sched"].values():
        for d in [d for d in sched if d < keep_from]:
            del sched[d]
    return msgs


def pending_reminders(addresses, state, t: dt.datetime) -> list:
    out = []
    for a in addresses:
        for s, e, k in timeline(state["sched"].get(a["id"], {})):
            key = f"{a['id']}|{s.isoformat()}"
            if k != "0" or e <= t or key in state["reminded"]:
                continue
            out.append((s - dt.timedelta(minutes=LEAD_MIN), s, e, a, key))
    return sorted(out, key=lambda x: x[0])


def reminder_text(a, st, s, e, t) -> str:
    mins = (s - t).total_seconds() / 60
    rng = f"{s:%H:%M}–{fmt_end(e, s.date())}"
    if mins >= 1:
        head = f"⏰ <b>Через {fmt_dur(mins)} отключение света</b>"
    else:
        head = "🔴 <b>Сейчас по графику нет света</b>"
    return (f"{head}\n{addr_line(a, st)}\n🔴 {rng} · {fmt_dur((e - s).total_seconds() / 60)}\n"
            f"💡 По графику свет вернётся в {fmt_end(e, s.date())}")


NOTIFY_ON = env("NOTIFY_POWER_ON", "1").lower() not in ("0", "off", "no", "false", "нет")
ON_GRACE = dt.timedelta(minutes=60)  # если GitHub запустил бота с опозданием — всё равно сообщить


def pending_power_on(addresses, state, t: dt.datetime) -> list:
    """Концы отключений по графику → сообщение «свет включили»."""
    if not NOTIFY_ON:
        return []
    out = []
    for a in addresses:
        sched = state["sched"].get(a["id"], {})
        if not sched:
            continue
        last = dt.date.fromisoformat(max(sched)) + dt.timedelta(days=1)
        horizon = dt.datetime(last.year, last.month, last.day, tzinfo=TZ)  # дальше графика ещё нет
        tl = timeline(sched)
        for idx, (s, e, k) in enumerate(tl):
            key = f"{a['id']}|on|{e.isoformat()}"
            if k != "0" or key in state["reminded"] or e < t - ON_GRACE or e >= horizon:
                continue
            nxt = tl[idx + 1] if idx + 1 < len(tl) else None
            out.append((e, s, nxt, a, key, tl))
    return sorted(out, key=lambda x: x[0])


def power_on_text(a, st, s, e, nxt, tl, t) -> str:
    lines = [f"💡 <b>Свет включили</b> — по графику в {e:%H:%M}", addr_line(a, st),
             f"Без света было {fmt_dur((e - s).total_seconds() / 60)} ({s:%H:%M}–{fmt_end(e, s.date())})"]
    if nxt and nxt[2] == "?" and nxt[0] == e:
        lines.append(f"🟡 Но до {fmt_end(nxt[1], e.date())} возможно отключение")
    later = next((x for x in tl if x[2] == "0" and x[0] >= e), None)
    if later:
        lines.append(f"Следующее отключение: {rel_day(later[0].date(), t.date())} "
                     f"{later[0]:%H:%M}–{fmt_end(later[1], later[0].date())}")
    else:
        lines.append("Дальше отключений в графике нет")
    if st.get("home") and is_unscheduled(st["home"].split("|")[0]):
        lines.append(f"⚠️ Но ДТЭК показывает по адресу: {html.escape(st['home'].split('|')[0])}")
    return "\n".join(lines)


def send_reminders(addresses, state, out: Outbox) -> None:
    deadline = time.time() + SLEEP_WINDOW
    if not state.get("on_init"):  # не сообщать задним числом об уже прошедших отключениях
        for e, *_, key, _tl in pending_power_on(addresses, state, now()):
            if e <= now():
                state["reminded"][key] = now().isoformat()
        state["on_init"] = True
    while True:
        t = now()
        md = morning_due(state, t)
        if md and md <= t:
            if out.send(morning_text(addresses, state, t)):
                state["morning_sent"] = t.date().isoformat()
            md = None
        ons = pending_power_on(addresses, state, t)
        for e, s, nxt, a, key, tl in [x for x in ons if x[0] <= t]:
            if out.send(power_on_text(a, state["addr"].get(a["id"], {}), s, e, nxt, tl, t), quiet_at_night=True):
                state["reminded"][key] = t.isoformat()
        rem = pending_reminders(addresses, state, t)
        for due, s, e, a, key in [r for r in rem if r[0] <= t]:
            if out.send(reminder_text(a, state["addr"].get(a["id"], {}), s, e, t), quiet_at_night=True):
                state["reminded"][key] = t.isoformat()
        save_state(state)
        events = ([r[0] for r in rem if r[0] > t] + [x[0] for x in ons if x[0] > t]
                  + ([md] if md else []))
        if not events or NOW_OVERRIDE:
            break
        wait = (min(events) - t).total_seconds()
        if time.time() + wait > deadline:
            break
        log(f"жду {int(wait)} с до следующего сообщения")
        time.sleep(wait + 1)
    cutoff = now() - dt.timedelta(days=2)
    for key in [k for k in state["reminded"] if dt.datetime.fromisoformat(k.rsplit("|", 1)[1]) < cutoff]:
        del state["reminded"][key]


def status_text(addresses, state, t: dt.datetime) -> str:
    lines = ["📊 <b>Статус</b>"]
    if state.get("last_ok"):
        lo = dt.datetime.fromisoformat(state["last_ok"])
        lines.append(f"Проверка графика: {lo:%d.%m %H:%M} ({state.get('last_source', '')})")
    if state.get("fail"):
        lines.append(f"⚠️ Последние {state['fail']} попыток получить график не удались")
    if state.get("last_update"):
        lines.append(f"ДТЭК обновил график: {html.escape(state['last_update'])}")
    for a in addresses:
        st = state["addr"].get(a["id"], {})
        lines.append("")
        lines.append(addr_line(a, st))
        tl = [x for x in timeline(state["sched"].get(a["id"], {})) if x[2] == "0" and x[1] > t]
        cur = next((x for x in tl if x[0] <= t < x[1]), None)
        if cur:
            lines.append(f"Сейчас: 🔴 по графику света нет до {fmt_end(cur[1], t.date())}")
        else:
            lines.append("Сейчас: 🟢 по графику свет есть")
        nxt = next((x for x in tl if x[0] > t), None)
        if nxt:
            lines.append(f"Следующее отключение: {rel_day(nxt[0].date(), t.date())} "
                         f"{nxt[0]:%H:%M}–{fmt_end(nxt[1], nxt[0].date())}")
        elif not cur:
            lines.append("Отключений в известном графике больше нет")
        if st.get("home") and is_unscheduled(st["home"].split("|")[0]):
            lines.append(f"⚡ {html.escape(st['home'].replace('|', ' '))}")
    return "\n".join(lines)


HELP = ("Команды: /today — свет сегодня, /tomorrow — завтра, /status — что сейчас, "
        "/weather — погода, /morning — утренняя сводка, /stop — отписаться.")


def welcome_text(addresses, state, today: dt.date) -> str:
    on = " и когда по графику включат свет" if NOTIFY_ON else ""
    lines = ["✅ <b>Ты подключен(а) к свет-боту</b>",
             f"Предупреждаю за {fmt_dur(LEAD_MIN)} до отключения, пишу когда ДТЭК меняет график{on}."]
    if MORNING_TIME.lower() not in ("off", "no", "нет", "0", "false"):
        lines[-1] += f" Каждое утро в {MORNING_TIME} — свет и погода на день."
    for a in addresses:
        lines += ["", addr_line(a, state["addr"].get(a["id"], {})), full_schedule(a["id"], state, today)]
    return "\n".join(lines + ["", HELP])


def handle_commands(updates, addresses, state, out: Outbox, skip_start: set) -> None:
    t = now()
    for u in updates:
        msg = u.get("message") or {}
        cid = (msg.get("chat") or {}).get("id")
        if cid not in state.get("chats", []):
            continue
        text = (msg.get("text") or "").strip().lower()
        cmd = text.split()[0].split("@")[0] if text else ""
        if cmd in ("/today", "сегодня", "/сегодня", "сьогодні"):
            day = t.date()
        elif cmd in ("/tomorrow", "завтра", "/завтра"):
            day = t.date() + dt.timedelta(days=1)
        elif cmd in ("/status", "статус", "/help", "/start"):
            if not (cmd == "/start" and cid in skip_start):
                out.send_to(cid, status_text(addresses, state, t))
            continue
        elif cmd in ("/weather", "погода", "/погода"):
            out.send_to(cid, weather_text(addresses, state, t.date(), from_hour=t.hour))
            continue
        elif cmd in ("/morning", "утро", "сводка"):
            out.send_to(cid, morning_text(addresses, state, t))
            continue
        else:
            out.send_to(cid, HELP)
            continue
        parts = []
        for a in addresses:
            st = state["addr"].get(a["id"], {})
            slots = state["sched"].get(a["id"], {}).get(day.isoformat())
            parts.append(f"{addr_line(a, st)}\n{fmt_day(slots, day, t.date())}"
                         if slots or day == t.date() else
                         f"{addr_line(a, st)}\n<b>{day_title(day, t.date())}</b>\nДТЭК ещё не опубликовал график")
        out.send_to(cid, "\n\n".join(parts))


# --------------------------------------------------------------------------

def config_error(text: str) -> int:
    # Ошибка настройки: при ручном запуске — красный крестик в Actions,
    # по расписанию — тихо (иначе GitHub шлёт письмо каждые 10 минут).
    log(text)
    return 2 if env("GITHUB_EVENT_NAME") in ("", "workflow_dispatch") else 0


def run_once() -> int:
    token = env("TELEGRAM_BOT_TOKEN")
    if not token and not DRY_RUN:
        return config_error("Нет секрета TELEGRAM_BOT_TOKEN (Settings → Secrets and variables → Actions)")
    addresses = parse_addresses(env("ADDRESSES"))
    if not addresses:
        return config_error("Нет секрета ADDRESSES, например «Дом; Лиманка; Перлинна; 1а»")
    state = load_state()
    tg = Telegram(token) if token else None
    updates = get_updates(tg, state)
    new_subs = resolve_chats(state, updates)
    if not state["chats"] and not DRY_RUN:
        log("Не знаю, кому писать: открой своего бота в Telegram и нажми Start, потом перезапусти.")
        save_state(state)
        return 0
    if tg and state.get("commands_set") != 3 and not DRY_RUN:
        try:
            tg.call("setMyCommands", commands=[
                {"command": "today", "description": "Свет: график на сегодня"},
                {"command": "tomorrow", "description": "Свет: график на завтра"},
                {"command": "status", "description": "Что сейчас со светом"},
                {"command": "weather", "description": "Погода на сегодня"},
                {"command": "morning", "description": "Утренняя сводка: свет + погода"},
                {"command": "stop", "description": "Отписаться от уведомлений"}])
            state["commands_set"] = 3
        except Exception as e:
            log(f"setMyCommands: {e}")
    out = Outbox(tg, state)

    fact, homes, src, err = fetch_all(addresses, state)
    today = now().date()
    first_time = any(not state["addr"].get(a["id"], {}).get("init") for a in addresses)
    if fact is None:
        state["fail"] = state.get("fail", 0) + 1
        log(f"график не получен ({state['fail']} раз подряд)")
        if state["fail"] == FAIL_ALERT_AFTER:
            out.send("⚠️ <b>Не получается достать график с сайта ДТЭК</b> "
                     f"(уже {state['fail']} проверок подряд).\n"
                     "Напоминания идут по последнему известному графику. "
                     "Проверь график вручную: dtek-oem.com.ua/ua/shutdowns\n"
                     f"<i>{html.escape(err or '')[:300]}</i>")
    else:
        if state.get("fail", 0) >= FAIL_ALERT_AFTER:
            out.send("✅ Снова получаю график ДТЭК.")
        state["fail"] = 0
        state["last_ok"] = now().isoformat()
        state["last_source"] = src
        state["last_update"] = str(fact.get("update") or "")
        for m in process(fact, homes, addresses, state, today):
            out.send(m)
        log(f"ок: {src}; очереди: "
            + ", ".join(show_group(state['addr'].get(a['id'], {}).get('group') or '?') for a in addresses))
    save_state(state)
    owner = state["chats"][0] if state["chats"] else None
    for cid, name in new_subs:
        if name is None:
            out.send_to(cid, "Отписал(а). Чтобы снова получать уведомления — нажми /start.")
            continue
        if not first_time:  # при первом запуске приветствие уже ушло всем
            out.send_to(cid, welcome_text(addresses, state, today))
        if owner and cid != owner:
            out.send_to(owner, f"👤 К свет-боту подключился(ась): {html.escape(name)}")
    handle_commands(updates, addresses, state, out,
                    skip_start={c for c, n in new_subs} if not first_time else set(state["chats"]))
    if env("MORNING_NOW").lower() == "true":  # кнопка в Actions: прислать сводку сейчас
        out.send(morning_text(addresses, state, now()))
    send_reminders(addresses, state, out)
    save_state(state)
    return 0


def main() -> int:
    global DRY_RUN, SLEEP_WINDOW
    p = argparse.ArgumentParser(description="Свет-бот ДТЭК → Telegram")
    p.add_argument("--loop", action="store_true", help="работать постоянно")
    p.add_argument("--interval", type=int, default=300, help="пауза между проверками в --loop, сек")
    p.add_argument("--dry-run", action="store_true", help="не отправлять, а печатать сообщения")
    args = p.parse_args()
    DRY_RUN = args.dry_run
    if not args.loop:
        return run_once()
    SLEEP_WINDOW = args.interval
    while True:
        started = time.time()
        try:
            run_once()
        except Exception:
            traceback.print_exc()
        time.sleep(max(30, args.interval - (time.time() - started)))


if __name__ == "__main__":
    sys.exit(main())
