#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Свет-бот: графики отключений ДТЭК Одесские электросети (dtek-oem.com.ua) → Telegram.

Любой, кто напишет боту, присылает свой адрес («Лиманка, Перлинна, 1а», город можно
не писать, если это Одесса) или номер очереди («5.1») и получает уведомления:
за час до отключения, «свет включили», изменения графика, график на завтра,
внеплановые отключения по адресу и утреннюю сводку — свет и погода на день.

  python bot.py            одна проверка (так его запускает GitHub Actions)
  python bot.py --loop     работать постоянно (свой компьютер / сервер)
  python bot.py --dry-run  ничего не отправлять, печатать сообщения в консоль

Зависимостей нет (стандартная библиотека Python 3.9+). Если сайт ДТЭК не отдаёт
данные обычному запросу, бот сам поставит Playwright и откроет сайт в headless-браузере.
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
import shutil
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
DEFAULT_CITY = env("DEFAULT_CITY", "Одеса")
LEAD_MIN = int(env("LEAD_MINUTES", "60"))
SLEEP_WINDOW = int(env("SLEEP_WINDOW", "0"))      # сколько секунд запуск может ждать событий
LINGER = int(env("LINGER_SECONDS", "240"))         # после сообщения пользователя — ждать ещё N сек
FAIL_ALERT_AFTER = int(env("FAIL_ALERT_AFTER", "6"))
STATE_FILE = env("STATE_FILE", "state/state.json")
MIRROR_URL = env("MIRROR_URL", "")
MORNING_TIME = env("MORNING_TIME", "08:00")        # «off» — выключить утреннюю сводку
NOTIFY_ON = env("NOTIFY_POWER_ON", "1").lower() not in ("0", "off", "no", "false", "нет")
MAX_SUBS = 5
ON_GRACE = dt.timedelta(minutes=60)
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
OFF_WORDS = ("off", "no", "нет", "0", "false")

DRY_RUN = False
ALWAYS_ON = False  # --loop: всё время ждать сообщений, а не только после переписки
NOW_OVERRIDE: dt.datetime | None = None  # для тестов


def now() -> dt.datetime:
    return NOW_OVERRIDE or dt.datetime.now(TZ)


def log(*a) -> None:
    # Логи в открытом репозитории публичны: адреса и имена туда не пишем.
    print(*a, file=sys.stderr, flush=True)


class SourceError(Exception):
    """Не удалось получить данные с сайта."""


class Blocked(SourceError):
    """Сайт не отдал данные (защита от ботов, пустая страница)."""


class AddressError(Exception):
    """Адрес не найден в базе ДТЭК (текст — для пользователя)."""


# ==========================================================================
# Сайт ДТЭК
# ==========================================================================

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
    for rx in (r'name="csrf-token"\s+content="([^"]*)"', r'content="([^"]*)"\s+name="csrf-token"'):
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


AJAX_HEADERS = {"X-Requested-With": "XMLHttpRequest",
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"}


class HttpSource:
    """Обычные HTTP-запросы (быстро, без браузера)."""
    name = "сайт ДТЭК"

    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.csrf = ""

    def _req(self, url: str, fields=None, headers=None) -> str:
        h = {"User-Agent": UA, "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
             "Accept-Language": "uk-UA,uk;q=0.9,en;q=0.8"}
        h.update(headers or {})
        body = urllib.parse.urlencode(fields).encode() if fields is not None else None
        try:
            with self.opener.open(urllib.request.Request(url, data=body, headers=h), timeout=30) as r:
                return r.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise SourceError(f"{type(e).__name__}: {e}")

    def load(self) -> dict:
        page = self._req(BASE + "/ua/shutdowns")
        fact = check_fact(extract_js_object(page, "fact"), page)
        self.csrf = find_csrf(page)
        return fact

    def ajax(self, fields) -> dict:
        h = dict(AJAX_HEADERS, **{"X-CSRF-Token": self.csrf, "Referer": BASE + "/ua/shutdowns", "Origin": BASE})
        return parse_ajax(self._req(BASE + "/ua/ajax", fields, h))

    def close(self):
        pass


def ensure_playwright(need_browser: bool = True, deps: bool = False):
    try:
        importlib.import_module("playwright.sync_api")
    except ImportError:
        log("ставлю playwright…")
        cmd = [sys.executable, "-m", "pip", "install", "--quiet", "playwright"]
        if subprocess.run(cmd).returncode != 0:
            subprocess.run(cmd + ["--break-system-packages"], check=True)
        importlib.invalidate_caches()
    if need_browser:
        inst = [sys.executable, "-m", "playwright", "install", "chromium"]
        if deps and env("GITHUB_ACTIONS") == "true":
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
        args = ["--disable-blink-features=AutomationControlled"]
        chrome = shutil.which("google-chrome") or shutil.which("google-chrome-stable")
        ensure_playwright(need_browser=not chrome)
        from playwright.sync_api import sync_playwright
        self.pw = sync_playwright().start()
        try:
            self.browser = (self.pw.chromium.launch(headless=True, channel="chrome", args=args) if chrome
                            else self.pw.chromium.launch(headless=True, args=args))
        except Exception:  # нет системного Chrome / библиотек — ставим Chromium
            ensure_playwright(need_browser=True, deps=True)
            self.browser = self.pw.chromium.launch(headless=True, args=args)
        ctx = self.browser.new_context(user_agent=UA, locale="uk-UA", timezone_id="Europe/Kyiv")
        self.page = ctx.new_page()
        self.page.goto(BASE + "/ua/shutdowns", wait_until="domcontentloaded", timeout=90_000)
        fact, page = None, ""
        for _ in range(30):  # ждём, пока пройдёт проверка «вы не бот»
            try:
                page = self.page.content()
                fact = extract_js_object(page, "fact") or self.page.evaluate(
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
    return check_fact(obj.get("fact") if isinstance(obj, dict) else None)


class Dtek:
    """Ленивое подключение к сайту: страница грузится один раз за запуск."""

    def __init__(self):
        self.src = self.fact = self.name = None
        self.err = ""
        self.tried = False
        self._streets = None
        self._houses = {}

    def _open(self, *classes) -> bool:
        errs = []
        for cls in classes:
            src = cls()
            try:
                self.fact, self.src, self.name = src.load(), src, cls.name
                return True
            except Exception as e:
                errs.append(f"{cls.__name__}: {type(e).__name__}: {str(e)[:200]}")
                log(errs[-1])
                src.close()
        self.err = "; ".join(errs)
        return False

    def ready(self) -> bool:
        if not self.tried:
            self.tried = True
            if not self._open(HttpSource, BrowserSource) and MIRROR_URL:
                try:
                    self.fact, self.name = fetch_mirror(), "зеркало"
                except Exception as e:
                    self.err += f"; mirror: {e}"
        return self.fact is not None

    def ajax(self, fields) -> dict:
        if not self.ready() or not self.src:
            raise SourceError("сайт ДТЭК недоступен")
        try:
            return self.src.ajax(fields)
        except SourceError:
            if isinstance(self.src, HttpSource):  # страница отдалась, а ajax — нет: пробуем браузером
                self.src = None
                if self._open(BrowserSource):
                    return self.src.ajax(fields)
            raise

    def streets(self) -> dict:
        if self._streets is None:
            st = self.ajax([("method", "getStreets")]).get("streets")
            if not isinstance(st, dict) or not st:
                raise SourceError("getStreets: пустой список")
            self._streets = {c: (list(v.values()) if isinstance(v, dict) else list(v or [])) for c, v in st.items()}
        return self._streets

    def houses(self, city: str, street: str) -> dict:
        key = (city, street)
        if key not in self._houses:
            data = self.ajax([("method", "getHomeNum"),
                              ("data[0][name]", "city"), ("data[0][value]", city),
                              ("data[1][name]", "street"), ("data[1][value]", street),
                              ("data[2][name]", "house_num"), ("data[2][value]", "")]).get("data")
            if not isinstance(data, dict):
                raise SourceError("getHomeNum: нет data")
            self._houses[key] = {k: v for k, v in data.items() if k != "-" and isinstance(v, dict)}
        return self._houses[key]

    def close(self):
        if self.src:
            self.src.close()


# ==========================================================================
# Адреса
# ==========================================================================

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
    return " ".join(t for t in re.split(r"[\s.,]+", s) if t and t not in drop)


def norm_city(s):
    return _norm(s, CITY_WORDS)


def norm_street(s):
    return _norm(s, STREET_WORDS)


def norm_house(s: str) -> str:
    s = re.sub(r"[\s\-–_]", "", str(s).lower().translate(HOUSE_LAT))
    return re.sub(r"(?<=\d)[/\\](?=[^\d/\\])", "", s)  # «1/А» == «1а», но «1/1» ≠ «11»


def best_match(query: str, candidates, normf) -> list:
    q = normf(query)
    normed = {c: normf(c) for c in candidates}
    exact = [c for c, n in normed.items() if n == q]
    if exact:
        return exact
    words = [c for c, n in normed.items() if q and (q in n.split() or set(q.split()) <= set(n.split()))]
    if words:
        return words
    scored = sorted(((difflib.SequenceMatcher(None, q, n).ratio(), c) for c, n in normed.items()), key=lambda x: -x[0])
    return [c for s, c in scored if s >= 0.82][:3]


def suggestions(query: str, candidates, normf, n=5) -> str:
    q = normf(query)
    scored = sorted(((difflib.SequenceMatcher(None, q, normf(c)).ratio(), c) for c in candidates), key=lambda x: -x[0])
    return ", ".join(c for _, c in scored[:n])


def match_house(q: str, houses: dict):
    nq = norm_house(q)
    for k in houses:
        if norm_house(k) == nq:
            return k
    pref = [k for k in houses if norm_house(k).startswith(nq) and not norm_house(k)[len(nq):len(nq) + 1].isalnum()]
    return pref[0] if len(pref) == 1 else None


def house_info(rec: dict) -> dict:
    reasons = rec.get("sub_type_reason") or []
    if isinstance(reasons, str):
        reasons = [reasons]
    return {"groups": [norm_group(r) for r in reasons if isinstance(r, str) and r.strip()],
            "sub_type": str(rec.get("sub_type") or "").strip(),
            "start": str(rec.get("start_date") or "").strip(),
            "end": str(rec.get("end_date") or "").strip()}


HOUSE_RX = re.compile(r"(?:^|\s)(?:буд\.?|будинок|дом|д\.|№)?\s*(\d+\s*[/\-]?\s*[а-яіїєґa-z]?(?:/\S+)?)$", re.I)


def parse_user_text(text: str):
    """→ ("group", "GPV5.1") | ("ask_sub", "5") | ("addr", город, улица, дом) | ("need_house",) | None."""
    t = re.sub(r"\s+", " ", text.strip().strip(".!"))
    compact = t.lower().replace(" ", "")
    m = re.fullmatch(r"(?:черга|чергу|очередь|очереди|група|группа|гпв|gpv)?№?([1-6])[.,]([12])", compact)
    if m:
        return ("group", f"GPV{m.group(1)}.{m.group(2)}")
    if re.fullmatch(r"(?:черга|чергу|очередь|група|группа)?№?([1-6])", compact):
        return ("ask_sub", compact[-1])
    parts = [p.strip() for p in re.split(r"[,;\n]+", t) if p.strip()]
    if not parts or not re.search(r"[а-яіїєґa-z]", t, re.I) or (not re.search(r"\d", t) and len(t.split()) == 1):
        return None
    m = HOUSE_RX.search(parts[-1])
    if not m:
        return ("need_house",)
    house = re.sub(r"\s+", "", m.group(1))
    rest = parts[-1][:m.start()].strip()
    parts = parts[:-1] + ([rest] if rest else [])
    if not parts:
        return ("need_house",)
    city, street = (parts[0], " ".join(parts[1:])) if len(parts) >= 2 else ("", parts[0])
    return ("addr", city, street, house)


def resolve_text(dtek: Dtek, city: str, street: str, house: str) -> dict:
    """Находит адрес в базе ДТЭК. Город не указан → Одесса, или первое слово — город."""
    cat = dtek.streets()
    keys = list(cat)
    explicit = bool(city)
    if explicit:
        cities = best_match(city, keys, norm_city)
        if not cities:
            raise AddressError(f"Не нашёл населённый пункт «{city}». Похожие: {suggestions(city, keys, norm_city)}")
    else:
        words, cities = street.split(), []
        for k in range(min(3, len(words) - 1), 0, -1):  # «Лиманка Перлинна 1а» — без запятых
            ex = [c for c in keys if norm_city(c) == norm_city(" ".join(words[:k]))]
            if ex:
                cities, street, explicit = ex, " ".join(words[k:]), True
                break
        if not cities:
            cities = [c for c in keys if norm_city(c) == norm_city(DEFAULT_CITY)]
    found = None
    for c in cities:
        m = best_match(street, [s for s in cat[c] if isinstance(s, str)], norm_street)
        if m:
            found = (c, m[0])
            break
    if not found and not explicit:  # нет в Одессе — ищем такую улицу по всей области
        hits = [c for c in keys if any(norm_street(s) == norm_street(street) for s in cat[c] if isinstance(s, str))]
        if len(hits) == 1:
            found = (hits[0], next(s for s in cat[hits[0]] if norm_street(s) == norm_street(street)))
        elif len(hits) > 1:
            raise AddressError(f"Улица «{street}» есть в нескольких местах: {', '.join(hits[:8])}. "
                               "Пришли с населённым пунктом, например: «Лиманка, Перлинна, 1а».")
    if not found:
        where = cities[0] if cities else DEFAULT_CITY
        sug = suggestions(street, cat.get(where, []), norm_street) if where in cat else ""
        raise AddressError(f"Не нашёл улицу «{street}» в «{where}». "
                           + (f"Похожие: {sug}. " if sug else "")
                           + "Названия — как на сайте ДТЭК, по-украински.")
    city, street = found
    houses = dtek.houses(city, street)
    hk = match_house(house, houses)
    if not hk:
        some = ", ".join(sorted(houses, key=lambda x: (len(x), x))[:40])
        raise AddressError(f"Нет дома «{house}» на «{street}» ({city}). В базе есть: {some}")
    return {"city": city, "street": street, "house": hk}


def addr_id(res: dict) -> str:
    return hashlib.sha1(f"{res['city']}|{res['street']}|{res['house']}".encode()).hexdigest()[:10]


def addr_label(a: dict) -> str:
    c = re.sub(r"^(м\.|с\.|смт\.?|с-ще)\s*", "", a["city"]).strip()
    s = re.sub(r"^(вул\.|вулиця)\s*", "", a["street"]).strip()
    base = f"{s} {a['house']}"
    return base if norm_city(c) == norm_city(DEFAULT_CITY) else f"{c}, {base}"


# ==========================================================================
# График
# ==========================================================================

# Каждый час — два получаса: '1' свет есть, '0' света нет, '?' возможно отключение
HOUR = {"yes": "11", "no": "00", "first": "01", "second": "10", "maybe": "??", "mfirst": "?1", "msecond": "1?"}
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
            out[dt.datetime.fromtimestamp(ts + 3 * 3600, TZ).date().isoformat()] = day  # ключ = полночь по Киеву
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


def fmt_day(slots, d: dt.date, today: dt.date, title: bool = True) -> str:
    lines = [f"<b>{day_title(d, today)}</b>"] if title else []
    if slots is None:
        return "\n".join(lines + ["ДТЭК ещё не опубликовал график"])
    ivs = intervals(slots)
    off = sum(e - s for s, e, k in ivs if k == "0") * 30
    if not off:
        lines.append("🟢 Отключений нет")
    for s, e, k in ivs:
        lines.append(f"🔴 {t_idx(s)}–{t_idx(e)} · {fmt_dur((e - s) * 30)}" if k == "0"
                     else f"🟡 {t_idx(s)}–{t_idx(e)} · возможно")
    if off:
        lines.append(f"Без света: {fmt_dur(off)}")
    return "\n".join(lines)


def short_day(slots: str) -> str:
    return ", ".join(f"{t_idx(s)}–{t_idx(e)}" for s, e, k in intervals(slots) if k == "0") or "без отключений"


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


def group_days(fact: dict, group: str, today: dt.date) -> dict:
    out = {}
    for d_iso, day in fact_days(fact).items():
        if dt.date.fromisoformat(d_iso) >= today:
            slots = day_slots(day, group)
            if slots is not None:
                out[d_iso] = slots
    return out


# ==========================================================================
# Погода (Open-Meteo, без ключа)
# ==========================================================================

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


def weather_place(state, city: str):
    lat, lon = env("WEATHER_LAT"), env("WEATHER_LON")
    if lat and lon:
        return float(lat), float(lon), env("WEATHER_PLACE")
    key = norm_city(city or DEFAULT_CITY)
    cache = state.setdefault("geo", {})
    if key in cache:
        return tuple(cache[key])
    geo = ODESA
    try:
        res = http_json("https://geocoding-api.open-meteo.com/v1/search",
                        {"name": key, "count": 20, "language": "uk", "countryCode": "UA"}).get("results") or []
        res.sort(key=lambda r: ("одес" not in str(r.get("admin1", "")).lower(), -(r.get("population") or 0)))
        if res:
            geo = (res[0]["latitude"], res[0]["longitude"], res[0].get("name") or key)
    except Exception as e:
        log(f"геокодер: {e}")
        return ODESA
    cache[key] = list(geo)
    return geo


def fmt_temp(x) -> str:
    v = int(round(float(x)))
    return f"+{v}°" if v > 0 else (f"−{-v}°" if v < 0 else "0°")


def weather_text(state, city: str, day: dt.date, from_hour: int = 0) -> str:
    lat, lon, place = weather_place(state, city)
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
                 (("утром", 8), ("днём", 14), ("вечером", 20)) if by_hour.get(h, {}).get("temperature_2m") is not None]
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


# ==========================================================================
# Состояние и пользователи
# ==========================================================================

def load_state() -> dict:
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    return st


def base_state(st: dict) -> dict:
    for k, v in (("users", {}), ("addrs", {}), ("gsched", {}), ("reminded", {}), ("fail", 0), ("tg_offset", 0)):
        st.setdefault(k, v)
    st["v"] = 2
    return st


def save_state(state: dict) -> None:
    os.makedirs(os.path.dirname(STATE_FILE) or ".", exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(tmp, STATE_FILE)


def migrate(state: dict) -> list:
    """Переносит состояние первой версии (один адрес из секрета ADDRESSES) в подписки."""
    if state.get("v") == 2:
        return []
    chats = [str(c) for c in state.get("chats", [])] or ([str(state["chat_id"])] if state.get("chat_id") else [])
    old_addr, old_sched = state.get("addr", {}), state.get("sched", {})
    names = state.get("names", {})
    keep = {k: state[k] for k in ("tg_offset", "fail", "last_ok", "last_source", "last_update", "geo",
                                  "commands_set") if k in state}
    state.clear()
    state.update(keep)
    base_state(state)
    group_of, subs = {}, []
    for oid, st in old_addr.items():
        res, g = st.get("resolved"), st.get("group")
        if not (res and g):
            continue
        aid = addr_id(res)
        state["addrs"][aid] = dict(res, group=g, home=st.get("home", ""))
        state["gsched"].setdefault(g, {}).update(old_sched.get(oid, {}))
        group_of[oid] = g
        subs.append({"addr": aid, "since": "2000-01-01T00:00:00+02:00"})
    for i, c in enumerate(chats):
        state["users"][c] = {"name": names.get(c, ""), "subs": [dict(s) for s in subs],
                             "joined": now().isoformat()}
        if i == 0:
            state["owner"] = c
    return chats


def migrate_reminded(old: dict, state: dict, chats: list, group_of: dict) -> None:
    for k, v in old.items():
        parts = k.split("|")
        g = group_of.get(parts[0])
        if g:
            kind = "on" if len(parts) == 3 else "rem"
            for c in chats:
                state["reminded"][f"{c}|{g}|{kind}|{parts[-1]}"] = v


def sub_group(state, sub) -> str | None:
    return state["addrs"].get(sub["addr"], {}).get("group") if "addr" in sub else sub.get("group")


def sub_label(state, sub) -> str:
    if "addr" in sub and sub["addr"] in state["addrs"]:
        return addr_label(state["addrs"][sub["addr"]])
    return f"очередь {show_group(sub.get('group', '?'))}"


def user_groups(state, uid) -> dict:
    """{группа: {"labels": [адреса], "since": datetime, "addrs": [id]}} для пользователя."""
    out = {}
    for sub in state["users"].get(uid, {}).get("subs", []):
        g = sub_group(state, sub)
        if not g:
            continue
        e = out.setdefault(g, {"labels": [], "since": None, "addrs": []})
        if "addr" in sub:
            e["labels"].append(addr_label(state["addrs"][sub["addr"]]))
            e["addrs"].append(sub["addr"])
        since = dt.datetime.fromisoformat(sub.get("since") or "2000-01-01T00:00:00+02:00")
        e["since"] = since if e["since"] is None else min(e["since"], since)
    return out


def subscribers(state, group) -> dict:
    out = {}
    for uid in state["users"]:
        ug = user_groups(state, uid)
        if group in ug:
            out[uid] = ug[group]
    return out


def addr_users(state, aid) -> list:
    return [uid for uid, u in state["users"].items() if any(s.get("addr") == aid for s in u.get("subs", []))]


def group_line(group: str, labels: list) -> str:
    if labels:
        return f"🏠 {html.escape('; '.join(labels))} · очередь <b>{show_group(group)}</b>"
    return f"🔌 Очередь <b>{show_group(group)}</b>"


def user_city(state, uid) -> str:
    for sub in state["users"].get(uid, {}).get("subs", []):
        if "addr" in sub and sub["addr"] in state["addrs"]:
            return state["addrs"][sub["addr"]]["city"]
    return DEFAULT_CITY


def person_name(chat: dict) -> str:
    name = " ".join(x for x in (chat.get("first_name"), chat.get("last_name")) if x) or "без имени"
    return name + (f" (@{chat['username']})" if chat.get("username") else "")


# ==========================================================================
# Telegram
# ==========================================================================

class Telegram:
    def __init__(self, token: str):
        self.base = f"https://api.telegram.org/bot{token}/"

    def call(self, method: str, http_timeout: int = 40, **params):
        req = urllib.request.Request(self.base + method, data=json.dumps(params).encode(),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=http_timeout) as r:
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
    def __init__(self, tg, state):
        self.tg, self.state = tg, state
        self.sent = []  # (chat_id, text)

    def send_to(self, uid, text: str, quiet_at_night: bool = False) -> bool:
        self.sent.append((str(uid), text))
        if DRY_RUN or not self.tg:
            print(f"\n----- сообщение → {uid} -----\n" + text, flush=True)
            return True
        silent = quiet_at_night and (now().hour >= 23 or now().hour < 7)  # ночью без звука
        err = None
        for attempt in range(3):
            try:
                self.tg.call("sendMessage", chat_id=int(uid), text=text[:4000], parse_mode="HTML",
                             disable_web_page_preview=True, disable_notification=silent)
                return True
            except RuntimeError as e:  # Telegram ответил ошибкой — повтор не поможет
                err = e
                break
            except Exception as e:  # обрыв связи — пробуем ещё
                err = e
                log(f"сеть, повтор {attempt + 1}: {type(e).__name__}")
                time.sleep(2 + 3 * attempt)
        log(f"не отправилось: {err}")
        if "blocked" in str(err).lower() or "deactivated" in str(err).lower():
            self.state["users"].pop(str(uid), None)  # человек заблокировал бота
        return False

    def owner(self, text: str) -> None:
        if self.state.get("owner"):
            self.send_to(self.state["owner"], text)


def get_updates(tg, state, poll: int = 0) -> list:
    """poll > 0 — ждать новые сообщения до poll секунд (long polling)."""
    if not tg:
        return []
    try:
        ups = tg.call("getUpdates", http_timeout=poll + 15, offset=state.get("tg_offset", 0),
                      timeout=poll, allowed_updates=["message"])
    except Exception as e:
        if "webhook" in str(e).lower():
            log("бот переехал на вебхук (Vercel) — эта версия останавливается")
            raise SystemExit(0)
        log(f"getUpdates: {e}")
        return []
    if ups:
        state["tg_offset"] = ups[-1]["update_id"] + 1
    return ups


# ==========================================================================
# Тексты
# ==========================================================================

def features_text() -> str:
    on = ", пишу «свет включили»" if NOTIFY_ON else ""
    morning = f", а в {MORNING_TIME} присылаю сводку: свет и погода на день" if MORNING_TIME.lower() not in OFF_WORDS else ""
    return (f"Предупреждаю за {fmt_dur(LEAD_MIN)} до отключения{on}, сообщаю, когда ДТЭК меняет график "
            f"и публикует график на завтра{morning}.")


HOW_TO = ("Пришли адрес одной строкой: <b>населённый пункт, улица, дом</b>, например "
          "«Лиманка, Перлинна, 1а». Если это Одесса, город можно не писать: «Дерибасівська, 5». "
          "Или просто номер очереди, например <b>5.1</b>.")

HELP = ("<b>Команды</b>\n/today — свет сегодня\n/tomorrow — завтра\n/status — что сейчас\n"
        "/weather — погода\n/morning — утренняя сводка\n/my — мои адреса\n/stop — отписаться от всего\n\n"
        "Добавить адрес — просто пришли его, например «Лиманка, Перлинна, 1а» или «5.1».")


def welcome_text(state, uid) -> str:
    u = state["users"][uid]
    lines = ["👋 <b>Привет! Это свет-бот</b> — графики отключений ДТЭК Одесские электросети.", "",
             features_text(), ""]
    if u.get("subs"):
        lines += [my_text(state, uid), "", "Добавить ещё — просто пришли адрес или очередь."]
    else:
        lines += [HOW_TO]
    return "\n".join(lines)


def my_text(state, uid) -> str:
    subs = state["users"].get(uid, {}).get("subs", [])
    if not subs:
        return "У тебя пока нет адресов. " + HOW_TO
    lines = ["📋 <b>Твои адреса и очереди</b>"]
    for i, s in enumerate(subs, 1):
        g = sub_group(state, s)
        lab = sub_label(state, s)
        tail = f" · очередь {show_group(g)}" if g and "addr" in s else ("" if g else " · вне графика")
        lines.append(f"{i}. {html.escape(lab)}{tail} — удалить: /del{i}")
    return "\n".join(lines)


def schedule_block(state, group, today: dt.date) -> str:
    sched = state["gsched"].get(group, {})
    days = [d for d in sorted(sched) if dt.date.fromisoformat(d) >= today]
    if not days:
        return "Графика пока нет."
    return "\n\n".join(fmt_day(sched[d], dt.date.fromisoformat(d), today) for d in days)


def current_off(state, group, t):
    return next((x for x in timeline(state["gsched"].get(group, {})) if x[2] == "0" and x[0] <= t < x[1]), None)


def reminder_text(line, s, e, t) -> str:
    mins = (s - t).total_seconds() / 60
    head = f"⏰ <b>Через {fmt_dur(mins)} отключение света</b>" if mins >= 1 else "🔴 <b>Сейчас по графику нет света</b>"
    return (f"{head}\n{line}\n🔴 {s:%H:%M}–{fmt_end(e, s.date())} · {fmt_dur((e - s).total_seconds() / 60)}\n"
            f"💡 По графику свет вернётся в {fmt_end(e, s.date())}")


def power_on_text(state, line, group, s, e, tl, idx, addrs, t) -> str:
    lines = [f"💡 <b>Свет включили</b> — по графику в {e:%H:%M}", line,
             f"Без света было {fmt_dur((e - s).total_seconds() / 60)} ({s:%H:%M}–{fmt_end(e, s.date())})"]
    nxt = tl[idx + 1] if idx + 1 < len(tl) else None
    if nxt and nxt[2] == "?" and nxt[0] == e:
        lines.append(f"🟡 Но до {fmt_end(nxt[1], e.date())} возможно отключение")
    later = next((x for x in tl if x[2] == "0" and x[0] >= e), None)
    lines.append(f"Следующее отключение: {rel_day(later[0].date(), t.date())} {later[0]:%H:%M}–"
                 f"{fmt_end(later[1], later[0].date())}" if later else "Дальше отключений в графике нет")
    for aid in addrs:
        home = state["addrs"].get(aid, {}).get("home", "")
        if home and is_unscheduled(home.split("|")[0]):
            lines.append(f"⚠️ Но ДТЭК показывает по адресу: {html.escape(home.split('|')[0])}")
    return "\n".join(lines)


def status_text(state, uid, t) -> str:
    lines = ["📊 <b>Статус</b>"]
    if state.get("last_ok"):
        lines.append(f"Проверка графика: {dt.datetime.fromisoformat(state['last_ok']):%d.%m %H:%M}")
    if state.get("fail"):
        lines.append(f"⚠️ Последние {state['fail']} попыток получить график не удались")
    if state.get("last_update"):
        lines.append(f"ДТЭК обновил график: {html.escape(state['last_update'])}")
    for g, info in user_groups(state, uid).items():
        lines += ["", group_line(g, info["labels"])]
        tl = [x for x in timeline(state["gsched"].get(g, {})) if x[2] == "0" and x[1] > t]
        cur = next((x for x in tl if x[0] <= t < x[1]), None)
        lines.append(f"Сейчас: 🔴 по графику света нет до {fmt_end(cur[1], t.date())}" if cur
                     else "Сейчас: 🟢 по графику свет есть")
        nxt = next((x for x in tl if x[0] > t), None)
        if nxt:
            lines.append(f"Следующее отключение: {rel_day(nxt[0].date(), t.date())} "
                         f"{nxt[0]:%H:%M}–{fmt_end(nxt[1], nxt[0].date())}")
        elif not cur:
            lines.append("Отключений в известном графике больше нет")
        for aid in info["addrs"]:
            home = state["addrs"].get(aid, {}).get("home", "")
            if home and is_unscheduled(home.split("|")[0]):
                lines.append(f"⚡ {html.escape(home.replace('|', ' '))}")
    if len(lines) <= 4 and not user_groups(state, uid):
        lines += ["", HOW_TO]
    return "\n".join(lines)


def day_text(state, uid, day: dt.date, today: dt.date) -> str:
    parts = [f"{group_line(g, info['labels'])}\n{fmt_day(state['gsched'].get(g, {}).get(day.isoformat()), day, today)}"
             for g, info in user_groups(state, uid).items()]
    return "\n\n".join(parts) or HOW_TO


def morning_text(state, uid, t: dt.datetime) -> str:
    today = t.date()
    out = [f"☀️ <b>Доброе утро!</b> {WD_FULL[today.weekday()]}, {today.day} {MONTHS[today.month - 1]}"]
    for g, info in user_groups(state, uid).items():
        head = "💡 <b>Свет</b> · " + (html.escape("; ".join(info["labels"])) + " · " if info["labels"] else "") \
               + f"очередь {show_group(g)}"
        slots = state["gsched"].get(g, {}).get(today.isoformat())
        body = fmt_day(slots, today, today, title=False)
        cur = current_off(state, g, t)
        if cur:
            body = f"Сейчас света нет до {fmt_end(cur[1], today)}\n" + body
        for aid in info["addrs"]:
            home = state["addrs"].get(aid, {}).get("home", "")
            if home and is_unscheduled(home.split("|")[0]):
                body += f"\n⚡ {html.escape(home.replace('|', ' '))}"
        out.append(f"{head}\n{body}")
    out.append(weather_text(state, user_city(state, uid), today, from_hour=t.hour))
    return "\n\n".join(out)


# ==========================================================================
# Обработка сообщений пользователей
# ==========================================================================

class Ctx:
    def __init__(self, state, tg, out, dtek):
        self.state, self.tg, self.out, self.dtek = state, tg, out, dtek
        self.prompted = set()  # кому в этом запуске уже объяснили, как добавить адрес


def ensure_group(ctx, group: str) -> None:
    if group not in ctx.state["gsched"] and ctx.dtek.fact is not None:
        ctx.state["gsched"][group] = group_days(ctx.dtek.fact, group, now().date())


def add_subscription(ctx, uid: str, text: str, from_pending: bool = False) -> None:
    st, out, u = ctx.state, ctx.out, ctx.state["users"][uid]
    p = parse_user_text(text)
    if p is None or p[0] == "need_house":
        out.send_to(uid, ("Не хватает номера дома. " if p else "Не понял 🙂 ") + HOW_TO)
        return
    if p[0] == "ask_sub":
        out.send_to(uid, f"Уточни подгруппу: <b>{p[1]}.1</b> или <b>{p[1]}.2</b>?")
        return
    if len(u["subs"]) >= MAX_SUBS:
        out.send_to(uid, f"Можно до {MAX_SUBS} адресов. Удали лишний в /my.")
        return
    today, t = now().date(), now()
    if p[0] == "group":
        g = p[1]
        if any(s.get("group") == g for s in u["subs"]):
            out.send_to(uid, f"Очередь {show_group(g)} уже есть в /my.")
            return
        u["subs"].append({"group": g, "since": t.isoformat()})
        ctx.dtek.ready()
        ensure_group(ctx, g)
        out.send_to(uid, f"✅ <b>Подписал на очередь {show_group(g)}</b>\n\n{schedule_block(st, g, today)}\n\n"
                         f"{features_text()}\n\nЕщё адрес — просто пришли его. /my — список · /help — команды")
        return
    _, city, street, house = p
    try:
        if not ctx.dtek.ready() or not ctx.dtek.src:
            raise SourceError(ctx.dtek.err or "сайт ДТЭК недоступен")
        res = resolve_text(ctx.dtek, city, street, house)
        info = house_info(ctx.dtek.houses(res["city"], res["street"])[res["house"]])
    except AddressError as e:
        out.send_to(uid, f"🤔 {html.escape(str(e))}\n\n{HOW_TO}")
        return
    except SourceError:
        if not from_pending:
            u.setdefault("pending", []).append(text)
            out.send_to(uid, "Сайт ДТЭК сейчас не отвечает. Адрес запомнил — проверю при следующей попытке и напишу.")
        return
    aid = addr_id(res)
    if any(s.get("addr") == aid for s in u["subs"]):
        out.send_to(uid, f"Этот адрес уже есть: {html.escape(addr_label(res))}. /my — список")
        return
    g = info["groups"][0] if info["groups"] else None
    sig = "|".join([info["sub_type"], info["start"], info["end"]]) if info["sub_type"] else ""
    st["addrs"][aid] = dict(res, group=g, home=sig)
    u["subs"].append({"addr": aid, "since": t.isoformat()})
    label = html.escape(addr_label(st["addrs"][aid]))
    if not g:
        out.send_to(uid, f"✅ Добавил <b>{label}</b>.\nДТЭК не относит этот дом ни к одной очереди — по графику "
                         "его не отключают. Если появится внеплановое отключение, сообщу.")
        return
    ensure_group(ctx, g)
    msg = f"✅ <b>Готово!</b> {label} → очередь <b>{show_group(g)}</b>\n\n"
    cur = current_off(st, g, t)
    if cur:
        msg += f"🔴 Сейчас по графику света нет до {fmt_end(cur[1], t.date())}\n\n"
    if sig and is_unscheduled(info["sub_type"]):
        msg += f"⚡ {html.escape(sig.replace('|', ' '))}\n\n"
    msg += f"{schedule_block(st, g, today)}\n\n{features_text()}\n\nЕщё адрес — просто пришли его. /my — список · /help — команды"
    out.send_to(uid, msg)


def handle_update(ctx, upd: dict) -> None:
    st, out = ctx.state, ctx.out
    msg = upd.get("message") or {}
    chat = msg.get("chat") or {}
    if chat.get("type") != "private" or not chat.get("id"):
        return
    uid, text = str(chat["id"]), (msg.get("text") or "").strip()
    if not text:
        return
    is_new = uid not in st["users"]
    if is_new:
        st["users"][uid] = {"name": person_name(chat), "subs": [], "joined": now().isoformat()}
        if not st.get("owner"):
            st["owner"] = uid
        else:
            out.owner(f"👤 К свет-боту подключился(ась): {html.escape(person_name(chat))}")
        log("новый пользователь")
    low = text.lower()
    cmd = low.split()[0].split("@")[0] if low.startswith("/") else ""
    t = now()
    needs_subs = cmd in ("/today", "/tomorrow", "/status", "/morning", "/my", "/list") or cmd.startswith("/del")
    if needs_subs and not st["users"][uid]["subs"]:
        if uid not in ctx.prompted:
            out.send_to(uid, "У тебя пока нет адресов. " + HOW_TO)
            ctx.prompted.add(uid)
        return
    if cmd == "/start":
        if uid in ctx.prompted and not st["users"][uid]["subs"]:
            return
        out.send_to(uid, welcome_text(st, uid))
        ctx.prompted.add(uid)
    elif cmd in ("/help",):
        out.send_to(uid, HELP)
    elif cmd in ("/my", "/list"):
        out.send_to(uid, my_text(st, uid))
    elif cmd.startswith("/del"):
        num = cmd[4:] or (low.split()[1] if len(low.split()) > 1 else "")
        subs = st["users"][uid]["subs"]
        if num.isdigit() and 1 <= int(num) <= len(subs):
            gone = subs.pop(int(num) - 1)
            out.send_to(uid, f"Удалил: {html.escape(sub_label(st, gone))}.\n\n{my_text(st, uid)}")
        else:
            out.send_to(uid, my_text(st, uid))
    elif cmd == "/stop":
        st["users"].pop(uid, None)
        out.send_to(uid, "Отписал от всех уведомлений. Чтобы вернуться — нажми /start.")
    elif cmd in ("/today",):
        out.send_to(uid, day_text(st, uid, t.date(), t.date()))
    elif cmd in ("/tomorrow",):
        out.send_to(uid, day_text(st, uid, t.date() + dt.timedelta(days=1), t.date()))
    elif cmd in ("/status",):
        out.send_to(uid, status_text(st, uid, t))
    elif cmd in ("/weather",):
        out.send_to(uid, weather_text(st, user_city(st, uid), t.date(), from_hour=t.hour))
    elif cmd in ("/morning",):
        out.send_to(uid, morning_text(st, uid, t))
    elif cmd:
        out.send_to(uid, HELP)
    elif low in ("сегодня", "сьогодні"):
        out.send_to(uid, day_text(st, uid, t.date(), t.date()))
    elif low == "завтра":
        out.send_to(uid, day_text(st, uid, t.date() + dt.timedelta(days=1), t.date()))
    elif low in ("погода",):
        out.send_to(uid, weather_text(st, user_city(st, uid), t.date(), from_hour=t.hour))
    else:
        add_subscription(ctx, uid, text)


# ==========================================================================
# Изменения на сайте → уведомления
# ==========================================================================

def handle_batch(ctx, updates: list) -> None:
    """Одинаковые сообщения подряд (пять /start) — один ответ."""
    seen = set()
    for u in updates:
        m = u.get("message") or {}
        key = ((m.get("chat") or {}).get("id"), (m.get("text") or "").strip().lower())
        if key in seen:
            continue
        seen.add(key)
        handle_update(ctx, u)


def used_groups(state) -> set:
    return {g for uid in state["users"] for g in user_groups(state, uid)}


def refresh_addresses(ctx) -> None:
    """Очередь дома и внеплановые отключения по каждому адресу подписчиков."""
    st, out = ctx.state, ctx.out
    used = {s["addr"] for u in st["users"].values() for s in u.get("subs", []) if "addr" in s}
    for aid in sorted(used):
        a = st["addrs"].get(aid)
        if not a:
            continue
        try:
            rec = ctx.dtek.houses(a["city"], a["street"]).get(a["house"])
        except SourceError as e:
            log(f"дома: {e}")
            return
        if rec is None:
            continue
        info = house_info(rec)
        newg = info["groups"][0] if info["groups"] else None
        if newg and a.get("group") and newg != a["group"]:
            old, a["group"] = a["group"], newg
            ensure_group(ctx, newg)
            for uid in addr_users(st, aid):
                out.send_to(uid, f"🔀 <b>Очередь изменилась: {show_group(old)} → {show_group(newg)}</b>\n"
                                 f"🏠 {html.escape(addr_label(a))}\n\n{schedule_block(st, newg, now().date())}")
        elif newg:
            a["group"] = newg
        sig = "|".join([info["sub_type"], info["start"], info["end"]]) if info["sub_type"] else ""
        prev = a.get("home", "")
        if sig != prev:
            text = None
            if sig and is_unscheduled(info["sub_type"]):
                when = " ".join(x for x in (f"с {info['start']}" if info["start"] else "",
                                            f"до {info['end']}" if info["end"] else "") if x)
                text = (f"⚡ <b>{html.escape(info['sub_type'])}</b>\n🏠 {html.escape(addr_label(a))}"
                        + (f"\n{html.escape(when)} (ориентировочно)" if when else ""))
            elif not sig and prev and is_unscheduled(prev.split("|")[0]):
                text = f"💡 ДТЭК больше не показывает внеплановое отключение.\n🏠 {html.escape(addr_label(a))}"
            if text:
                for uid in addr_users(st, aid):
                    out.send_to(uid, text)
            a["home"] = sig
    for aid in [k for k in st["addrs"] if k not in used]:
        del st["addrs"][aid]


def refresh_schedules(ctx) -> None:
    st, out, fact = ctx.state, ctx.out, ctx.dtek.fact
    today = now().date()
    upd = str(fact.get("update") or "").strip()
    upd_line = f"\n<i>ДТЭК обновил: {html.escape(upd)}</i>" if upd else ""
    groups = used_groups(st)
    for g in sorted(groups):
        new_days = group_days(fact, g, today)
        if g not in st["gsched"]:
            st["gsched"][g] = new_days
            continue
        sched = st["gsched"][g]
        for d_iso, slots in sorted(new_days.items()):
            old = sched.get(d_iso)
            sched[d_iso] = slots
            if old == slots:
                continue
            d = dt.date.fromisoformat(d_iso)
            if old is None:
                head = "📅 <b>График на завтра</b>" if d == today + dt.timedelta(days=1) else "📅 <b>Новый график</b>"
                tail = ""
            else:
                head, tail = "🔄 <b>Изменился график</b>", f"\n<i>было: {short_day(old)}</i>"
            for uid, info in subscribers(st, g).items():
                out.send_to(uid, f"{head}\n{group_line(g, info['labels'])}\n\n{fmt_day(slots, d, today)}{tail}{upd_line}")
    keep_from = (today - dt.timedelta(days=1)).isoformat()
    for g in list(st["gsched"]):
        if g not in groups:
            del st["gsched"][g]
            continue
        for d in [d for d in st["gsched"][g] if d < keep_from]:
            del st["gsched"][g][d]


def retry_pending(ctx) -> None:
    for uid, u in list(ctx.state["users"].items()):
        for text in u.pop("pending", []):
            add_subscription(ctx, uid, text, from_pending=True)


# ==========================================================================
# События по времени: напоминания, «свет включили», утренняя сводка
# ==========================================================================

def morning_due(u: dict, t: dt.datetime):
    if MORNING_TIME.lower() in OFF_WORDS or not u.get("subs"):
        return None
    try:
        hh, mm = (int(x) for x in MORNING_TIME.split(":"))
    except ValueError:
        return None
    due = t.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if u.get("morning_sent") == t.date().isoformat() or t > due + dt.timedelta(hours=3):
        return None
    if u.get("joined") and dt.datetime.fromisoformat(u["joined"]) > due:  # подписался позже — с завтра
        return None
    return due


def pending_events(state, t: dt.datetime) -> list:
    ev, rem = [], state["reminded"]
    for g, sched in state["gsched"].items():
        subs = subscribers(state, g)
        if not subs or not sched:
            continue
        last = dt.date.fromisoformat(max(sched)) + dt.timedelta(days=1)
        horizon = dt.datetime(last.year, last.month, last.day, tzinfo=TZ)  # дальше графика ещё нет
        tl = timeline(sched)
        for idx, (s, e, k) in enumerate(tl):
            if k != "0":
                continue
            for uid, info in subs.items():
                key = f"{uid}|{g}|rem|{s.isoformat()}"
                if s > info["since"] and e > t and key not in rem:
                    ev.append((s - dt.timedelta(minutes=LEAD_MIN), "rem", uid, g, key, (s, e, info)))
                key = f"{uid}|{g}|on|{e.isoformat()}"
                if NOTIFY_ON and e > info["since"] and e >= t - ON_GRACE and e < horizon and key not in rem:
                    ev.append((e, "on", uid, g, key, (s, e, tl, idx, info)))
    for uid, u in state["users"].items():
        md = morning_due(u, t)
        if md:
            ev.append((md, "morning", uid, None, None, None))
    return sorted(ev, key=lambda x: x[0])


def send_due(ctx, t: dt.datetime) -> list:
    st, out = ctx.state, ctx.out
    evs = pending_events(st, t)
    for when, kind, uid, g, key, data in [e for e in evs if e[0] <= t]:
        if kind == "morning":
            if out.send_to(uid, morning_text(st, uid, t)):
                st["users"][uid]["morning_sent"] = t.date().isoformat()
        elif kind == "rem":
            s, e, info = data
            if out.send_to(uid, reminder_text(group_line(g, info["labels"]), s, e, t), quiet_at_night=True):
                st["reminded"][key] = t.isoformat()
        elif kind == "on":
            s, e, tl, idx, info = data
            text = power_on_text(st, group_line(g, info["labels"]), g, s, e, tl, idx, info["addrs"], t)
            if out.send_to(uid, text, quiet_at_night=True):
                st["reminded"][key] = t.isoformat()
    return [e for e in evs if e[0] > t]


def event_loop(ctx, had_messages: bool) -> None:
    """Шлёт события вовремя; пока ждёт — принимает сообщения и отвечает сразу."""
    st = ctx.state
    start = time.time()
    hard = start + SLEEP_WINDOW
    linger = hard if ALWAYS_ON else (min(hard, start + LINGER) if had_messages else 0)
    while True:
        t = now()
        later = send_due(ctx, t)
        save_state(st)
        if NOW_OVERRIDE:
            break
        wake = time.time() + (later[0][0] - t).total_seconds() if later else None
        until = min(hard, max(linger, wake if wake and wake <= hard else 0))
        left = until - time.time()
        if left <= 0:
            break
        if ctx.tg:
            t0 = time.time()
            ups = get_updates(ctx.tg, st, int(max(1, min(25, left))))
            if not ups and time.time() - t0 < 1:  # Telegram ответил ошибкой сразу — не долбим
                time.sleep(min(left, 5))
            handle_batch(ctx, ups)
            if ups:
                linger = min(hard, time.time() + LINGER)
                save_state(st)
        else:
            time.sleep(min(left, 60) + 0.5)
    cutoff = now() - dt.timedelta(days=2)
    for key in [k for k in st["reminded"] if dt.datetime.fromisoformat(k.rsplit("|", 1)[1]) < cutoff]:
        del st["reminded"][key]


# ==========================================================================

def run_once() -> int:
    token = env("TELEGRAM_BOT_TOKEN")
    if not token and not DRY_RUN:
        log("Нет секрета TELEGRAM_BOT_TOKEN (Settings → Secrets and variables → Actions)")
        return 2 if env("GITHUB_EVENT_NAME") in ("", "workflow_dispatch") else 0
    state = load_state()
    old = dict(state)
    migrated = migrate(state)
    if migrated:
        migrate_reminded(old.get("reminded", {}), state, migrated,
                         {oid: st.get("group") for oid, st in old.get("addr", {}).items() if st.get("group")})
    base_state(state)
    tg = Telegram(token) if token else None
    out = Outbox(tg, state)
    dtek = Dtek()
    ctx = Ctx(state, tg, out, dtek)
    try:
        if tg and state.get("commands_set") != 4 and not DRY_RUN:
            try:
                tg.call("setMyCommands", commands=[
                    {"command": "today", "description": "Свет: график на сегодня"},
                    {"command": "tomorrow", "description": "Свет: график на завтра"},
                    {"command": "status", "description": "Что сейчас со светом"},
                    {"command": "weather", "description": "Погода на сегодня"},
                    {"command": "morning", "description": "Утренняя сводка: свет и погода"},
                    {"command": "my", "description": "Мои адреса и очереди"},
                    {"command": "stop", "description": "Отписаться от уведомлений"}])
                state["commands_set"] = 4
            except Exception as e:
                log(f"setMyCommands: {e}")
        for uid in migrated:
            out.send_to(uid, "🆕 <b>Обновление свет-бота</b>\nТеперь адреса задаются прямо здесь: пришли адрес "
                             "(«Лиманка, Перлинна, 1а») или очередь («5.1»), и я буду присылать уведомления по нему. "
                             "Подключать можно друзей — каждый пишет свой адрес.\n\n" + my_text(state, uid)
                             + "\n\n" + HELP)
        updates = get_updates(tg, state)
        if not state["users"] and not updates:
            log("пока никто не подписан")
            return 0
        handle_batch(ctx, updates)  # команды — сразу из сохранённого графика; адреса сами откроют сайт
        save_state(state)
        if dtek.ready():
            if state.get("fail", 0) >= FAIL_ALERT_AFTER:
                out.owner("✅ Снова получаю график ДТЭК.")
            state.update(fail=0, last_ok=now().isoformat(), last_source=dtek.name,
                         last_update=str(dtek.fact.get("update") or ""))
            if dtek.src:
                refresh_addresses(ctx)
            refresh_schedules(ctx)
            retry_pending(ctx)
            log(f"ок: {dtek.name}; пользователей: {len(state['users'])}; очереди: "
                + ", ".join(show_group(g) for g in sorted(used_groups(state))))
        else:
            state["fail"] = state.get("fail", 0) + 1
            log(f"график не получен ({state['fail']} раз подряд)")
            if state["fail"] == FAIL_ALERT_AFTER:
                out.owner("⚠️ <b>Не получается достать график с сайта ДТЭК</b> "
                          f"(уже {state['fail']} проверок подряд).\nНапоминания идут по последнему известному "
                          "графику. Проверь вручную: dtek-oem.com.ua/ua/shutdowns\n"
                          f"<i>{html.escape(dtek.err or '')[:300]}</i>")
        save_state(state)
        if env("MORNING_NOW").lower() == "true":  # кнопка в Actions: прислать сводку сейчас
            for uid, u in state["users"].items():
                if u.get("subs"):
                    out.send_to(uid, morning_text(state, uid, now()))
        event_loop(ctx, had_messages=bool(updates))
    finally:
        dtek.close()
        save_state(state)
    return 0


def main() -> int:
    global DRY_RUN, SLEEP_WINDOW, ALWAYS_ON
    p = argparse.ArgumentParser(description="Свет-бот ДТЭК → Telegram")
    p.add_argument("--loop", action="store_true", help="работать постоянно, отвечать сразу")
    p.add_argument("--interval", type=int, default=300, help="как часто проверять сайт ДТЭК в --loop, сек")
    p.add_argument("--max-minutes", type=float, default=0, help="в --loop: завершиться через N минут (0 — никогда)")
    p.add_argument("--dry-run", action="store_true", help="не отправлять, а печатать сообщения")
    p.add_argument("--webhook-active", action="store_true", help="напечатать true, если у бота включён вебхук")
    args = p.parse_args()
    DRY_RUN = args.dry_run
    if args.webhook_active:
        try:
            url = Telegram(env("TELEGRAM_BOT_TOKEN")).call("getWebhookInfo").get("url")
        except Exception:
            url = ""
        print("true" if url else "false")
        return 0
    if not args.loop:
        return run_once()
    SLEEP_WINDOW, ALWAYS_ON = args.interval, True
    stop_at = time.time() + args.max_minutes * 60 if args.max_minutes else None
    while True:
        started = time.time()
        if stop_at and stop_at - started < 30:
            return 0
        if stop_at:
            SLEEP_WINDOW = int(max(5, min(args.interval, stop_at - started - 5)))
        try:
            run_once()
        except Exception:
            traceback.print_exc()
        os.environ["MORNING_NOW"] = ""  # «прислать сводку сейчас» — только один раз
        time.sleep(max(2, min(5, args.interval - (time.time() - started))))


if __name__ == "__main__":
    sys.exit(main())
