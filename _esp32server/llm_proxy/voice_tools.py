"""语音端的「联网查」和「记事」两个小工具，供 qqbot_llm_proxy 调用。

- web_context(text)：问天气/汇率/新闻这类需要实时信息的问题时，抓一小段回来塞给模型
- capture_note(text)：听到「记一下…」「提醒我…」就落一条笔记，之后在记忆注入里带上
"""
from __future__ import annotations

import html as _html
import json
import logging
import re
import time
from datetime import date, datetime
from pathlib import Path
import os

import requests

from project_paths import resolve_from_root

log = logging.getLogger("voice-tools")

_STATE_DIR = resolve_from_root(os.environ.get("QQBOT_STATE_DIR"), "state")
_NOTES_FILE = _STATE_DIR / "voice-notes.json"

_session = requests.Session()
# 这台机器配过系统代理（127.0.0.1:7890），代理没开时 requests 会全部连不上
_session.trust_env = False
_session.headers.update({
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Accept-Language": "zh-CN,zh;q=0.9",
})

# 命中这些词才联网，普通闲聊不走网络
_WEB_TRIGGER = re.compile(
    r"天气|气温|下雨|降雨|空气|雾霾|汇率|股价|油价|比分|热搜|新闻|最新|查一下|搜一下|"
    r"多少钱|今天几号|星期几|几点了|现在几点"
)
_WEATHER = re.compile(r"天气|气温|下雨|降雨|空气|雾霾")
_CITY = re.compile(r"(?:^|[\s，,])([\u4e00-\u9fa5]{2,4})(?:市|区|县)?的?(?:天气|气温|下雨|降雨)")
_NOTE_TRIGGER = re.compile(r"记一下|记住|帮我记|帮我记住|别忘|提醒我")

_cache: dict[str, tuple[float, str]] = {}
_weather_code = {
    0: "晴", 1: "多云", 2: "多云", 3: "阴", 45: "雾", 48: "雾",
    51: "小雨", 53: "小雨", 55: "中雨", 61: "小雨", 63: "中雨", 65: "大雨",
    71: "小雪", 73: "中雪", 75: "大雪", 80: "阵雨", 81: "阵雨", 82: "暴雨",
    95: "雷阵雨", 96: "雷阵雨", 99: "雷阵雨",
}


def _now_reply() -> str:
    now = datetime.now()
    week = "一二三四五六日"[now.weekday()]
    return f"现在是 {now.strftime('%Y年%m月%d日 %H:%M')}，星期{week}。"


def _geocode(city: str):
    try:
        r = _session.get(
            "https://geocoding-api.open-meteo.com/v1/search",
            params={"name": city, "count": 1, "language": "zh", "format": "json"},
            timeout=8,
        )
        got = (r.json().get("results") or [None])[0]
        if got:
            return got["latitude"], got["longitude"], got.get("name") or city
    except Exception as exc:  # noqa: BLE001
        log.warning("地理编码失败 %s: %s", city, exc)
    return None


def _weather_reply(city: str) -> str:
    spot = _geocode(city)
    if not spot and len(city) > 2:
        # 「北京明天」这种被时间词粘住的，从长到短再试一次
        for size in range(len(city) - 1, 1, -1):
            spot = _geocode(city[:size])
            if spot:
                break
    if not spot:
        return ""
    lat, lon, name = spot
    try:
        r = _session.get(
            "https://api.open-meteo.com/v1/forecast",
            params={
                "latitude": lat, "longitude": lon,
                "daily": "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weathercode",
                "timezone": "Asia/Shanghai", "forecast_days": 3,
            },
            timeout=10,
        )
        d = r.json().get("daily") or {}
        days = d.get("time") or []
        if not days:
            return ""
        parts = []
        for i, day in enumerate(days[:3]):
            label = "今天" if i == 0 else ("明天" if i == 1 else day[5:])
            code = (d.get("weathercode") or [0])[i]
            parts.append(
                f"{label}{_weather_code.get(code, '')}"
                f"{d['temperature_2m_min'][i]:.0f}~{d['temperature_2m_max'][i]:.0f}℃"
                f"（降水概率 {d['precipitation_probability_max'][i]:.0f}%）"
            )
        return f"{name}：" + "；".join(parts)
    except Exception as exc:  # noqa: BLE001
        log.warning("天气查询失败: %s", exc)
        return ""


def _bing_snippets(query: str, limit: int = 2) -> str:
    try:
        r = _session.get("https://www.bing.com/search", params={"q": query}, timeout=10)
        blocks = re.findall(r'<li class="b_algo".*?</li>', r.text, re.S)
        out = []
        for block in blocks[:limit]:
            text = re.sub(r"<[^>]+>", "", block)
            text = _html.unescape(re.sub(r"\s+", " ", text)).strip()
            text = re.sub(r"^https?://\S+", "", text).strip()
            if text:
                out.append(text[:150])
        return "\n".join(out)
    except Exception as exc:  # noqa: BLE001
        log.warning("Bing 查询失败: %s", exc)
        return ""


def web_context(user_text: str) -> str:
    """需要实时信息就返回一段给模型的上下文，否则返回空串。"""
    text = " ".join(str(user_text or "").split())
    if not text or not _WEB_TRIGGER.search(text):
        return ""
    now = time.time()
    hit = _cache.get(text)
    if hit and now - hit[0] < 300:
        return hit[1]

    pieces = []
    if re.search(r"几点|几号|星期", text):
        pieces.append(_now_reply())
    if _WEATHER.search(text):
        cleaned = re.sub(r"(明天|今天|后天|昨天|最近|未来|这周|下周|\d+天)", "", text)
        cap = _CITY.search(cleaned + " ")
        city = (cap.group(1) if cap else "") or "北京"
        got = _weather_reply(city)
        if got:
            pieces.append(got)
    if not pieces:
        got = _bing_snippets(text)
        if got:
            pieces.append(got)
    result = "\n".join(p for p in pieces if p)
    if result:
        _cache[text] = (now, result)
        log.info("联网查到: %s", result[:80])
    return result


def capture_note(user_text: str) -> str:
    """听到「记一下…」就存一条，返回存了什么（没存返回空串）。"""
    text = " ".join(str(user_text or "").split())
    if not text or not _NOTE_TRIGGER.search(text):
        return ""
    body = _NOTE_TRIGGER.sub("", text, count=1).strip(" ，,。.、：:")
    if len(body) < 2:
        return ""
    notes = recent_notes(limit=200)
    notes.append({"at": datetime.now().isoformat(timespec="seconds"), "text": body[:200]})
    notes = notes[-200:]
    try:
        _STATE_DIR.mkdir(parents=True, exist_ok=True)
        _NOTES_FILE.write_text(
            json.dumps({"notes": notes}, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        log.info("记下: %s", body[:60])
    except Exception as exc:  # noqa: BLE001
        log.warning("记事写盘失败: %s", exc)
        return ""
    return body


def recent_notes(limit: int = 5) -> list[dict]:
    try:
        data = json.loads(_NOTES_FILE.read_text(encoding="utf-8-sig"))
        notes = data.get("notes") or []
    except Exception:  # noqa: BLE001
        return []
    # 只带 30 天内的
    keep = []
    for item in notes[-limit:]:
        try:
            at = date.fromisoformat(str(item.get("at"))[:10])
        except Exception:  # noqa: BLE001
            continue
        if (date.today() - at).days <= 30:
            keep.append(item)
    return keep


def notes_context(limit: int = 5) -> str:
    notes = recent_notes(limit=limit)
    if not notes:
        return ""
    lines = []
    for item in notes:
        day = str(item.get("at") or "")[:10]
        day = day[5:] if len(day) >= 10 else day
        lines.append(f"- {day} {item.get('text')}")
    return "他让你记着的事：\n" + "\n".join(lines)
