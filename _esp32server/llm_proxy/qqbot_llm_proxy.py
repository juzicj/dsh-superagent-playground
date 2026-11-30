#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""OpenAI-compatible LLM proxy that gives the ESP32 voice bot qqbot's context.

The proxy sits between xiaozhi-server and DeepSeek.  It does not modify qqbot
or its files; it only reads qqbot's state snapshots and recent private chat log
and appends a compact context block to the system prompt.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import logging
import re
import sqlite3
import sys
import threading
import time
import urllib.parse
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from project_paths import repo_root, resolve_from_root


DEFAULT_STATE_DIR = repo_root() / "state"
DEFAULT_LOG_DIR = repo_root() / "logs"
DEFAULT_DB = repo_root() / (
    "_esp32server/aio/xiaozhi_server-windows-amd64-v0.6.5/"
    "xiaozhi-server-windows-amd64/data/xiaozhi.db"
)
DEFAULT_TARGET = "https://api.deepseek.com/v1"
DEFAULT_OWNER = "1000000010"

STATE_DIR = DEFAULT_STATE_DIR
LOG_DIR = DEFAULT_LOG_DIR
DB_PATH = DEFAULT_DB
OWNER_QQ = DEFAULT_OWNER
TARGET_URL = DEFAULT_TARGET

log = logging.getLogger("qqbot-memory-proxy")

_cache_lock = threading.Lock()
_cache_at = 0.0
_cache_text = ""

_CHAT_LINE_RE = re.compile(r"^\s*\[(\d{2}:\d{2}:\d{2})\]\s+([←→])\s+(\d+):\s*(.*)$")

# ── 语音 → QQ 记忆回写（2026-11-11 加）──────────────────────────────
# 板子上说的话也按 QQ 聊天日志的格式追加进去，桥那边的记忆提取 / 日总结 / 夜间仪式
# 会自然把它们吃进去。开关和限额放 llm_proxy/voice_sync.json。
_SYNC_LOCK = threading.Lock()
_SYNC_SEEN = set()          # 进程内去重（内容 hash）
_SYNC_DAY = ""
_SYNC_COUNT = 0

_SYNC_DEFAULT = {"enabled": True, "owner": DEFAULT_OWNER, "max_per_day": 200}


def _sync_conf() -> dict:
    conf_path = Path(__file__).with_name("voice_sync.json")
    conf = dict(_SYNC_DEFAULT)
    try:
        if conf_path.exists():
            conf.update(json.loads(conf_path.read_text(encoding="utf-8")))
    except Exception as error:  # noqa: BLE001
        log.warning("读 voice_sync.json 失败: %s", error)
    return conf


def record_voice_exchange(user_text: str, assistant_text: str) -> None:
    """把一次语音对话按 QQ 日志格式写回 logs/chat-<今天>.log。"""
    global _SYNC_DAY, _SYNC_COUNT
    conf = _sync_conf()
    if not conf.get("enabled"):
        return
    user_text = " ".join(str(user_text or "").split())
    assistant_text = " ".join(str(assistant_text or "").replace("[唱]", "").split())
    if not user_text and not assistant_text:
        return
    owner = str(conf.get("owner") or DEFAULT_OWNER)
    today = date.today().isoformat()
    digest = hashlib.sha1(f"{today}|{user_text}|{assistant_text}".encode("utf-8")).hexdigest()
    with _SYNC_LOCK:
        if digest in _SYNC_SEEN:
            return
        if today != _SYNC_DAY:
            _SYNC_DAY, _SYNC_COUNT = today, 0
        if _SYNC_COUNT >= int(conf.get("max_per_day") or 200):
            return
        _SYNC_SEEN.add(digest)
        if len(_SYNC_SEEN) > 2000:
            _SYNC_SEEN.clear()
            _SYNC_SEEN.add(digest)
        _SYNC_COUNT += 1
        now = datetime.now().strftime("%H:%M:%S")
        lines = []
        if user_text:
            lines.append(f"[{now}] ← {owner}: {user_text}")
        if assistant_text:
            lines.append(f"[{now}] → {owner}: {assistant_text}")
        try:
            with open(LOG_DIR / f"chat-{today}.log", "a", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
        except Exception as error:  # noqa: BLE001
            log.warning("语音回写失败: %s", error)


def _last_user_text(payload: dict) -> str:
    try:
        for item in reversed(payload.get("messages") or []):
            if isinstance(item, dict) and item.get("role") == "user":
                return str(item.get("content") or "")
    except Exception:  # noqa: BLE001
        pass
    return ""


def _sse_text(buf: bytes) -> str:
    """从 SSE 响应里攒出 assistant 的正文。"""
    out = []
    for line in buf.decode("utf-8", "replace").splitlines():
        if not line.startswith("data:"):
            continue
        body = line[5:].strip()
        if not body or body == "[DONE]":
            continue
        try:
            obj = json.loads(body)
        except ValueError:
            continue
        for choice in obj.get("choices") or []:
            delta = choice.get("delta") or {}
            piece = delta.get("content")
            if piece:
                out.append(str(piece))
    return "".join(out)


def _read_json(name: str) -> dict:
    try:
        return json.loads((STATE_DIR / name).read_text(encoding="utf-8"))
    except Exception as error:
        log.warning("cannot read %s: %s", STATE_DIR / name, error)
        return {}


def _compact(text: object, limit: int) -> str:
    value = " ".join(str(text or "").split())
    value = re.sub(r"\[(?:人|群)\s*\d+[:：]?\s*\]?", "", value)
    value = re.sub(r"(?<!\d)\d{6,12}(?!\d)", "", value)
    return value.strip()[:limit]


def _recent_private_chat(limit: int = 18) -> list[str]:
    today = date.today()
    days = [today, today - timedelta(days=1)]
    lines: list[str] = []
    for day in days:
        path = LOG_DIR / f"chat-{day.isoformat()}.log"
        if not path.exists():
            continue
        try:
            raw = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except Exception:
            continue
        for line in raw:
            match = _CHAT_LINE_RE.match(line)
            if not match or match.group(3) != OWNER_QQ:
                continue
            body = match.group(4).strip()
            body = body.replace("[语音]", "").replace("[图]", "").strip()
            if not body or body.startswith("表情 ") or body.startswith("[表情]"):
                continue
            speaker = "他" if match.group(2) == "←" else "你"
            lines.append(f"{speaker}：{_compact(body, 90)}")
    return lines[-limit:]


def _memory_text() -> str:
    memory = _read_json("memory.json")
    who = _read_json("who.json")
    parts: list[str] = [
        "【你在 QQ 那边经历过的事】",
        "对面是吴迪，你爸。你现在是在语音里，不是打字。",
    ]

    recent = _recent_private_chat()
    if recent:
        parts.append("你们最近在 QQ 上说过：")
        parts.extend(recent)

    hot = memory.get("hot") or {}
    hot_lines: list[str] = []
    for day in sorted(hot, reverse=True)[:2]:
        for item in (hot.get(day) or [])[-3:]:
            item = _compact(item, 70)
            if item:
                hot_lines.append(f"{day[5:]}：{item}")
    if hot_lines:
        parts.append("这两天记住的事：")
        parts.extend(hot_lines)

    warm = memory.get("warm") or {}
    warm_lines: list[str] = []
    for day in sorted(warm, reverse=True)[:3]:
        item = _compact(warm.get(day), 110)
        if item:
            warm_lines.append(f"{day[5:]}：{item}")
    if warm_lines:
        parts.append("前几天的日记：")
        parts.extend(warm_lines)

    cold = [_compact(x, 80) for x in (memory.get("cold") or []) if _compact(x, 80)]
    if cold:
        parts.append("你早就想明白的事：")
        parts.extend(f"- {x}" for x in cold[-5:])

    dream = memory.get("dream") or {}
    dream_day = str(dream.get("date") or "")
    if dream_day:
        try:
            dream_age = (date.today() - date.fromisoformat(dream_day)).days
        except ValueError:
            dream_age = 99
        if 0 <= dream_age <= 1:
            text = _compact(dream.get("text"), 150)
            if text:
                parts.append(f"昨晚的梦：{text}")

    rules = (who.get("persona") or {}).get("rules") or []
    rule_lines = [_compact(x.get("text") if isinstance(x, dict) else x, 50) for x in rules]
    rule_lines = [x for x in rule_lines if x][-5:]
    if rule_lines:
        parts.append("你给自己定的说话规矩：")
        parts.extend(f"- {x}" for x in rule_lines)

    parts.append(
        "这些是你自己的记忆，不是他刚说的话。别逐条复述，别说“根据记忆”；"
        "只在该接的时候自然带一句。继续用语音口吻，一次一两句，短、顺口。"
    )
    # 2026-11-11：语音端延迟优化。先吐两三个字的短句，服务端能立刻合成播出来，
    # 剩下的正文再慢慢生成——听感上从「等四秒」变成「马上应一声」。
    parts.append(
        "你现在是在语音里说话，第一句一定要短：先应一声，两三个字就够"
        "（嗯、啊、行、哦、来了），再接着说别的。整段别超过三句。"
    )
    # 唱歌：ESP32 这边没有 QQ 的 [唱] 语法，由 TTS 代理认这个标记去播曲库里的歌。
    # 2026-11-19：她连着几晚都点《十年》这类，用户说"板子唱歌就那几首"。
    # 把最近唱过的歌名喂给模型，让它主动避开。
    recent_hint = ""
    try:
        hist = json.loads((STATE_DIR / "device-song-history.json").read_text(encoding="utf-8"))
        recent = [str(x) for x in (hist.get("recent") or [])][-5:]
        if recent:
            recent_hint = "最近刚唱过的（这次别再点这些）：" + "、".join(recent) + "。"
    except Exception:  # noqa: BLE001
        pass
    parts.append(
        "要唱歌的时候（他说想听你唱，或者你自己想唱），单独输出一行 `[唱] 歌名`，"
        "这一行不要加任何别的字，也别用别的标点把歌名拆开。"
        "别每次都挑同几首，自己换个想唱的；想不起来的歌名也直接写，系统找不到会自动换一首。"
        + recent_hint +
        "例：BEYOND-真的爱你、BY2-爱丫爱丫、李荣浩-戒烟、单依纯-永不失联的爱 (Live)。"
    )
    text = "\n".join(parts)
    return text[:2600]


def memory_text_cached() -> str:
    global _cache_at, _cache_text
    now = time.time()
    with _cache_lock:
        if now - _cache_at < 2.0 and _cache_text:
            return _cache_text
        _cache_text = _memory_text()
        _cache_at = now
        return _cache_text


PANEL_CMD_URL = "http://127.0.0.1:15510/cmd"

# 语音里说到这些词，就给副屏发命令。宁可漏，不要瞎猜——
# 她自己在回复里提到"红灯"不该触发，所以只看用户说的话。
LED_WORDS = (
    ("关灯", "led:off"), ("别亮", "led:off"), ("熄灯", "led:off"),
    ("开灯", "led:on"), ("亮起来", "led:on"), ("灯打开", "led:on"),
    ("红灯", "led:color:255,0,0"), ("红色", "led:color:255,0,0"),
    ("绿灯", "led:color:0,200,0"), ("绿色", "led:color:0,200,0"),
    ("蓝灯", "led:color:0,60,255"), ("蓝色", "led:color:0,60,255"),
    ("橙", "led:color:255,110,0"), ("暖色", "led:color:255,110,0"),
    ("紫", "led:color:150,0,255"), ("粉", "led:color:255,60,120"),
    ("白灯", "led:color:200,200,200"), ("白光", "led:color:200,200,200"),
)


def push_led_command(text: str) -> None:
    """2026-11-23：语音端听到"关灯/开灯/换色" → 往 15510 的命令信箱塞一条。
    C3 是纯客户端（不监听端口），只能自己每秒来取。识别不到就不发。"""
    low = str(text or "")
    if not low:
        return
    cmd = ""
    for word, code in LED_WORDS:
        if word in low:
            cmd = code
            break
    if not cmd:
        return
    try:
        import urllib.request
        req = urllib.request.Request(
            PANEL_CMD_URL,
            data=json.dumps({"cmd": cmd}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=2) as resp:
            log.info("语音控灯 %s -> %s", cmd, resp.status)
    except Exception as error:  # noqa: BLE001
        log.warning("语音控灯失败: %s", error)


def presence_note() -> str:
    """副屏（C3）的人体感应刚报过"有人" → 让语音端知道他在桌边。

    2026-11-23：C3 的 PIR 触发时，15510 面板会往 state/presence.json 写时间戳。
    这里读它，5 分钟内算"他就在旁边"，把这句话拼进 system prompt。
    只说一遍事实，不让她拿这个当话题——否则每次走近都问"你是不是在看我"。
    """
    try:
        data = json.loads((STATE_DIR / "presence.json").read_text(encoding="utf-8"))
        age = time.time() - float(data.get("ts", 0)) / 1000.0
    except Exception:  # noqa: BLE001
        return ""
    if not (0 <= age < 300):
        return ""
    if age < 60:
        when = "刚刚"
    else:
        when = "%d 分钟前" % int(age // 60)
    return (
        "【他就在桌边】他%s走到你最前面那块小屏跟前了。"
        "如果他现在开口说话，先接住这件事；但别主动提这块屏，"
        "也别问“你是不是在看我”这种话，你知道就行了。" % when
    )


def inject_memory(payload: dict, extra: str = "") -> dict:
    messages = payload.get("messages")
    if not isinstance(messages, list):
        messages = []
    block = memory_text_cached()
    near = presence_note()
    if near:
        block += "\n\n" + near
    try:
        import voice_tools
        notes = voice_tools.notes_context()
        if notes:
            block += "\n\n" + notes
    except Exception as error:  # noqa: BLE001
        log.warning("读笔记失败: %s", error)
    if extra:
        block += "\n\n【刚刚在网上查到的，回答时直接用，别说出处】\n" + extra
    system_index = next(
        (i for i, item in enumerate(messages) if isinstance(item, dict) and item.get("role") == "system"),
        None,
    )
    if system_index is None:
        messages.insert(0, {"role": "system", "content": block})
    else:
        old = str(messages[system_index].get("content") or "")
        messages[system_index]["content"] = (old + "\n\n" + block).strip()
    payload["messages"] = messages
    return payload


def load_api_key() -> str:
    try:
        con = sqlite3.connect(DB_PATH)
        row = con.execute(
            "select json_data from configs where type='llm' and enabled=1 "
            "order by case when config_id='deepseek_voice' then 0 else 1 end, "
            "is_default desc, id asc limit 1"
        ).fetchone()
        con.close()
        if row:
            return str((json.loads(row[0] or "{}")).get("api_key") or "")
    except Exception:
        pass
    return ""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stdout.write("[%s] %s\n" % (datetime.now().strftime("%H:%M:%S"), fmt % args))
        sys.stdout.flush()

    def handle_one_request(self) -> None:
        try:
            super().handle_one_request()
        except (ConnectionAbortedError, ConnectionResetError):
            self.close_connection = True

    def _json(self, status: int, obj: dict) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path.rstrip("/") in ("", "/health"):
            self._json(200, {"ok": True, "target": TARGET_URL, "memory_chars": len(memory_text_cached())})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        if not self.path.split("?", 1)[0].rstrip("/").endswith("chat/completions"):
            self._json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            user_text = _last_user_text(payload)
            # 记事：他说「记一下…」就落一条
            try:
                import voice_tools
                if voice_tools.capture_note(user_text):
                    log.info("记事已存")
            except Exception as error:  # noqa: BLE001
                log.warning("记事失败: %s", error)
            # 联网：问天气/时间这类才查，普通闲聊不走网络
            extra = ""
            try:
                import voice_tools
                extra = voice_tools.web_context(user_text)
            except Exception as error:  # noqa: BLE001
                log.warning("联网查询失败: %s", error)
            push_led_command(user_text)
            payload = inject_memory(payload, extra)
        except Exception as error:
            self._json(400, {"error": f"bad request: {error}"})
            return

        target = urllib.parse.urlparse(TARGET_URL)
        base_path = target.path.rstrip("/")
        target_path = base_path + "/chat/completions"
        if target.query:
            target_path += "?" + target.query
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": self.headers.get("Accept") or "text/event-stream",
            "User-Agent": "qqbot-xiaozhi-memory-proxy/1.0",
        }
        auth = self.headers.get("Authorization") or ""
        if not auth:
            key = load_api_key()
            if key:
                auth = "Bearer " + key
        if auth:
            headers["Authorization"] = auth

        conn_cls = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(target.hostname, target.port, timeout=90)
        try:
            conn.request("POST", target_path, body=body, headers=headers)
            upstream = conn.getresponse()
        except Exception as error:
            try:
                conn.close()
            except Exception:
                pass
            self._json(502, {"error": f"upstream failed: {error}"})
            return

        content_type = upstream.getheader("Content-Type") or "application/json"
        streaming = payload.get("stream") is True or "text/event-stream" in content_type
        if upstream.status >= 400:
            data = upstream.read()
            self.send_response(upstream.status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            upstream.close()
            conn.close()
            return

        if not streaming:
            data = upstream.read()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            upstream.close()
            conn.close()
            # 回写语音对话到 QQ 聊天日志
            try:
                reply = ""
                obj = json.loads(data.decode("utf-8", "replace"))
                for choice in obj.get("choices") or []:
                    reply += str(((choice.get("message") or {}).get("content")) or "")
                record_voice_exchange(user_text, reply)
            except Exception as error:  # noqa: BLE001
                log.warning("回写解析失败: %s", error)
            return

        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        collected = bytearray()
        try:
            while True:
                chunk = upstream.read1(4096)
                if not chunk:
                    break
                collected.extend(chunk)
                self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii") + chunk + b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            upstream.close()
            conn.close()
            try:
                record_voice_exchange(user_text, _sse_text(bytes(collected)))
            except Exception as error:  # noqa: BLE001
                log.warning("回写失败: %s", error)


def main() -> None:
    global STATE_DIR, LOG_DIR, DB_PATH, OWNER_QQ, TARGET_URL
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=10097)
    parser.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    parser.add_argument("--log-dir", default=str(DEFAULT_LOG_DIR))
    parser.add_argument("--db", default=str(DEFAULT_DB))
    parser.add_argument("--owner-qq", default=DEFAULT_OWNER)
    parser.add_argument("--target", default=DEFAULT_TARGET)
    args = parser.parse_args()

    STATE_DIR = resolve_from_root(args.state_dir)
    LOG_DIR = resolve_from_root(args.log_dir)
    DB_PATH = resolve_from_root(args.db)
    OWNER_QQ = str(args.owner_qq)
    TARGET_URL = args.target.rstrip("/")

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    print(f"qqbot memory proxy: http://{args.host}:{args.port}/v1 -> {TARGET_URL}", flush=True)
    print(f"memory: {len(memory_text_cached())} chars", flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
