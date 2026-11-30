#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地 OpenAI 兼容 TTS 代理：把小智的 /v1/audio/speech 转发到硅基流动 CosyVoice2。

为什么要有这层：
- 小智的 openai TTS 提供方默认打 https://api.openai.com，配置里的 api_url 未必被读到；
  把它指到本机，就能确定请求到底发到哪儿，也方便以后换音色 / 加缓存。
"""
from __future__ import annotations

import argparse
import json
import logging
import os
from project_paths import resolve_from_root
import random
import re
import subprocess
import sys
import tempfile
import threading

import requests
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TARGET = "https://api.siliconflow.cn/v1/audio/speech"
MODEL = "FunAudioLLM/CosyVoice2-0.5B"
VOICE = ""
API_KEY = ""
SPEED_SCALE = 1.15  # 全局倍速，可在 sf_tts.json 里覆盖；用 ffmpeg atempo 实现
FFMPEG = ""         # 在 sf_tts.json 里配
EMOTION_VOICE = False  # 情绪 → 语气指令：实测这个克隆音色会把指令念出来（6.06s vs 2.30s），默认关闭
# 2026-11-11 晚：改用本地 rubberband 做音高/语速，保留共振峰，听感比 atempo 自然。
# 只在「明显情绪」的句子上动手，每句多约 1 秒，普通句子不走。
EMOTION_FX = True
EMOTION_FX_RULES = [
    (r"闭嘴|滚|烦死|生气|讨厌|有病|凭什么|欠揍", "rubberband=pitch=1.12:tempo=1.16:formant=preserved,volume=1.35", "生气"),
    (r"难过|委屈|想哭|难受|心疼|好惨", "rubberband=pitch=0.90:tempo=0.86:formant=preserved,volume=0.65", "难过"),
    (r"想你|爱你|亲亲|抱抱|撒娇|乖", "rubberband=pitch=1.10:tempo=0.98:formant=preserved,volume=1.1", "撒娇"),
]


def emotion_filter(text: str):
    """命中明显情绪就返回 (名字, ffmpeg 滤镜串)。"""
    if not EMOTION_FX:
        return None
    for pattern, flt, name in EMOTION_FX_RULES:
        if re.search(pattern, text):
            return name, flt
    return None


def apply_emotion_fx(audio: bytes, flt: str) -> bytes:
    """用 ffmpeg 处理一遍，失败就原样返回，绝不因为加个情绪把整句弄没。"""
    if not FFMPEG:
        return audio
    try:
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "in.mp3")
            dst = os.path.join(td, "out.mp3")
            with open(src, "wb") as f:
                f.write(audio)
            run = subprocess.run(
                [FFMPEG, "-y", "-loglevel", "error", "-i", src, "-filter:a", flt,
                 "-codec:a", "libmp3lame", "-q:a", "4", dst],
                capture_output=True, timeout=30,
            )
            if run.returncode == 0 and os.path.exists(dst) and os.path.getsize(dst) > 2000:
                with open(dst, "rb") as f:
                    return f.read()
            log.warning("情绪处理失败: %s", (run.stderr or b"")[:160])
    except Exception as exc:  # noqa: BLE001
        log.warning("情绪处理异常: %s", exc)
    return audio

# 情绪 → 语气指令。CosyVoice2 支持「指令 + <|endofprompt|> + 正文」，只改语调，不用二次编码。
EMOTION_RULES = [
    (r"生气|烦死|闭嘴|滚|凭什么|讨厌", "你在生气，语气冲一点，说得快一点"),
    (r"难过|想哭|委屈|难受|心疼", "你有点难过，声音低一点，慢一点"),
    (r"困|睡了|晚安|好累|歇会", "你困了，声音轻、有点含糊"),
    (r"喜欢|爱你|想你|亲亲|抱抱", "你在撒娇，声音软一点、甜一点"),
    (r"厉害|不错|真棒|我就说", "你有点得意，语气上扬"),
    (r"真的假的|不会吧|怎么可能|啊？", "你很惊讶"),
    (r"嘿嘿|笑死|哈哈|逗|乐", "你笑了，语气松快"),
]


def emotion_instruction(text: str) -> str:
    if not EMOTION_VOICE:
        return ""
    for pattern, instruction in EMOTION_RULES:
        if re.search(pattern, text):
            return instruction
    return ""

# 曲库：QQ 那边唱的歌就是这些 mp3。小智这边用同一条 TTS 通道把歌「当作语音」播出来。
SONG_DIR = str(resolve_from_root(os.environ.get("QQBOT_SONG_DIR"), "workspace/歌曲"))
_SONGS = None


def _norm(s):
    return "".join(ch for ch in str(s).lower() if ch.isalnum() or "\u4e00" <= ch <= "\u9fff")


def load_songs():
    global _SONGS
    if _SONGS is not None:
        return _SONGS
    _SONGS = {}
    try:
        for name in os.listdir(SONG_DIR):
            if name.lower().endswith(".mp3"):
                _SONGS[_norm(os.path.splitext(name)[0])] = os.path.join(SONG_DIR, name)
    except Exception as exc:  # noqa: BLE001
        log.warning("读曲库失败: %s", exc)
    return _SONGS


def _title_variants(text):
    """把「歌手-歌名」拆出歌名段，歌手对不上也能点到。

    2026-11-17：她在设备上点《王贰浪-把回忆拼好给你》，曲库里叫
    《cici_-把回忆拼好给你.mp3》——歌手不同，精确/包含匹配全落空，
    于是每次退化成随机挑一首，用户听到的就是"不是这首你唱错了"。
    """
    raw = str(text or "")
    parts = re.split(r"[-－—_/|、]+", raw)
    out = []
    for part in parts:
        key = _norm(part)
        if key and key not in out:
            out.append(key)
    # 歌名比歌手好认，长的先试
    out.sort(key=len, reverse=True)
    return out


def find_song(query):
    songs = load_songs()
    key = _norm(query)
    if not key:
        return None
    if key in songs:
        return songs[key]
    for name, path in songs.items():
        if key in name or name in key:
            return path
    # 歌手对不上：只拿歌名那一段去比
    for variant in _title_variants(query):
        if len(variant) < 2:
            continue
        if variant in songs:
            return songs[variant]
        for name, path in songs.items():
            if variant in name or name in variant:
                return path
    return None


# 2026-11-11：模型老是点那几首例子里的歌。这里兜底——点不到就从曲库里随机挑一首最近没唱过的。
_SONG_HISTORY_FILE = os.path.join(SONG_DIR, "..", "..", "state", "device-song-history.json")
_song_lock = threading.Lock()


def _load_song_history():
    try:
        with open(_SONG_HISTORY_FILE, encoding="utf-8-sig") as f:
            data = json.load(f)
        return [str(x) for x in (data.get("recent") or [])][-10:]
    except Exception:  # noqa: BLE001
        return []


def _note_song(name):
    with _song_lock:
        recent = _load_song_history()
        recent.append(name)
        recent = recent[-10:]
        try:
            with open(_SONG_HISTORY_FILE, "w", encoding="utf-8", newline="\n") as f:
                json.dump({"recent": recent}, f, ensure_ascii=False, indent=2)
        except Exception as exc:  # noqa: BLE001
            log.warning("写唱歌历史失败: %s", exc)


def pick_fresh_song():
    """随机挑一首最近 10 次没唱过的；全唱过就挑最久没唱的。"""
    songs = load_songs()
    if not songs:
        return None
    recent = _load_song_history()
    recent_set = set(recent)
    fresh = [(n, p) for n, p in songs.items() if n not in recent_set]
    if fresh:
        name, path = random.choice(fresh)
    else:
        name, path = random.choice(list(songs.items()))
    return name, path

log = logging.getLogger("sf-tts-proxy")

# 同文缓存：云端合成本身就要 2 秒起，重复的短句（“嗯”“我在呢”）没必要每次都花钱重算。
# 用普通 dict + 顺序淘汰，进程内，不落盘。
_CACHE = {}
_CACHE_ORDER = []
_CACHE_MAX = 300
_cache_lock = threading.Lock()


def cache_get(key):
    with _cache_lock:
        return _CACHE.get(key)


def cache_put(key, audio):
    with _cache_lock:
        if key in _CACHE:
            return
        _CACHE[key] = audio
        _CACHE_ORDER.append(key)
        while len(_CACHE_ORDER) > _CACHE_MAX:
            old = _CACHE_ORDER.pop(0)
            _CACHE.pop(old, None)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        log.info("%s - %s", self.address_string(), fmt % args)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw or b"{}")
        except Exception:
            body = {}

        payload = {
            "model": body.get("model") or MODEL,
            "input": body.get("input") or "",
            "voice": body.get("voice") or VOICE,
            "response_format": "mp3",
            "sample_rate": 32000,
            "speed": 1.0,
            "stream": False,
        }
        # 情绪 → 语气：指令必须放在 <|endofprompt|> 前面，CosyVoice2 只认这种写法。
        instruct = emotion_instruction(payload["input"])
        if instruct:
            payload["input"] = instruct + "<|endofprompt|>" + payload["input"]
            log.info("情绪语气: %s", instruct)
        log.info("tts 请求: %d 字, voice=%s", len(payload["input"]), payload["voice"][:28])

        # 唱歌：模型输出 [唱] 歌名 → 直接回曲库里那首 mp3，让它当语音播出去。
        raw_input = payload["input"].strip()
        marker = None
        if raw_input.startswith("[唱]"):
            marker = raw_input[3:].strip()
        elif raw_input.startswith("【唱】"):
            marker = raw_input[3:].strip()
        if marker is not None:
            path = find_song(marker)
            picked = os.path.splitext(os.path.basename(path))[0] if path else None
            if not path:
                # 点不到（模型乱说/说的不是曲库里的）→ 从曲库随机挑一首最近没唱过的，
                # 总比每次都唱那几首例子强。
                fallback = pick_fresh_song()
                if fallback:
                    picked, path = fallback
                    log.info("点歌没找到「%s」，改唱: %s", marker, picked)
                else:
                    log.warning("点歌没找到且曲库为空: %s", marker)
            elif picked:
                # 2026-11-19：她老点同几首（《十年》连着三晚）。模型点名的那首要是
                # 刚刚唱过，就换成最近没唱过的，别让板子翻来覆去那几首。
                recent = _load_song_history()[-3:]
                if _norm(picked) in [_norm(x) for x in recent]:
                    fallback = pick_fresh_song()
                    if fallback:
                        log.info("「%s」刚唱过，换成: %s", picked, fallback[0])
                        picked, path = fallback
            if path:
                with open(path, "rb") as f:
                    audio = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(audio)))
                self.end_headers()
                self.wfile.write(audio)
                _note_song(picked)
                log.info("唱歌: %s (%d bytes)", os.path.basename(path), len(audio))
                return

        ckey = (payload["voice"], payload["input"], payload["speed"])
        cached = cache_get(ckey)
        if cached:
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(cached)))
            self.end_headers()
            self.wfile.write(cached)
            log.info("tts 缓存命中: %d bytes", len(cached))
            return

        # 用 requests 而不是 urllib：Windows 上 urllib 会读注册表里的系统代理，
        # 代理软件一关就 Connection refused（2026-11-10 就在这坑里泡了一次）。
        try:
            # trust_env=False：不吃系统代理/环境变量代理，本机代理软件一关就不会 502。
            session = requests.Session()
            session.trust_env = False
            resp = session.post(
                TARGET,
                headers={"Authorization": "Bearer " + API_KEY},
                json=payload,
                timeout=90,
            )
            if resp.status_code != 200:
                raise RuntimeError(f"上游 HTTP {resp.status_code}: {resp.text[:200]}")
            audio = resp.content
            audio = maybe_speedup(audio)
            fx = emotion_filter(raw_input)
            if fx:
                log.info("情绪处理: %s", fx[0])
                audio = apply_emotion_fx(audio, fx[1])
            cache_put(ckey, audio)
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            log.info("tts 返回: %d bytes", len(audio))
        except Exception as exc:  # noqa: BLE001
            log.error("转发生成失败: %s", exc)
            data = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)


def maybe_speedup(audio):
    """用 ffmpeg atempo 做固定倍速。上游 speed 参数不稳定，自己动手更可控。"""
    if not FFMPEG or abs(SPEED_SCALE - 1.0) < 0.02 or not audio:
        return audio
    try:
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "in.mp3")
            dst = os.path.join(td, "out.mp3")
            with open(src, "wb") as f:
                f.write(audio)
            run = subprocess.run(
                [FFMPEG, "-y", "-loglevel", "error", "-i", src,
                 "-filter:a", f"atempo={SPEED_SCALE:.3f}",
                 "-codec:a", "libmp3lame", "-q:a", "4", dst],
                capture_output=True, timeout=30,
            )
            if run.returncode == 0 and os.path.exists(dst) and os.path.getsize(dst) > 2000:
                with open(dst, "rb") as f:
                    return f.read()
            log.warning("atempo 失败: %s", (run.stderr or b"")[:160])
    except Exception as exc:  # noqa: BLE001
        log.warning("atempo 异常: %s", exc)
    return audio


def synth(text):
    """真正调上游合一句，返回 mp3 bytes（抛异常表示失败）。"""
    payload = {
        "model": MODEL,
        "input": text,
        "voice": VOICE,
        "response_format": "mp3",
        "sample_rate": 32000,
        "speed": 1.0,
        "stream": False,
    }
    session = requests.Session()
    session.trust_env = False  # 不吃系统代理
    resp = session.post(TARGET, headers={"Authorization": "Bearer " + API_KEY}, json=payload, timeout=90)
    if resp.status_code != 200:
        raise RuntimeError(f"上游 HTTP {resp.status_code}: {resp.text[:200]}")
    return resp.content


# 开场白几乎每次都这几个词，开机先合成好，第一次开口能省两秒。
# 2026-11-11：模型实际吐出来的是「嗯，」「行，」这种带逗号的，两种标点都预热。
PREWARM = [
    "嗯。", "嗯，", "啊，", "行，", "哦，", "来了。",
    "我在呢。", "怎么了？", "你说。", "行吧。",
]


def prewarm():
    for text in PREWARM:
        key = (VOICE, text, 1.0)
        if cache_get(key):
            continue
        try:
            audio = synth(text)
            cache_put(key, audio)
            log.info("预热完成: %s (%d bytes)", text, len(audio))
        except Exception as exc:  # noqa: BLE001
            log.warning("预热失败 %s: %s", text, exc)


def main():
    global API_KEY, VOICE, SPEED_SCALE, FFMPEG
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--key", default="")
    parser.add_argument("--voice", default="")
    args = parser.parse_args()

    # 优先读同目录 sf_tts.json（key 不写进命令行，避免出现在进程列表里）
    conf = {}
    conf_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sf_tts.json")
    if os.path.exists(conf_path):
        try:
            # utf-8-sig：PS 5.1 的 Set-Content 会加 BOM，直接用 utf-8 读会炸
            with open(conf_path, encoding="utf-8-sig") as f:
                conf = json.load(f)
        except Exception as exc:  # noqa: BLE001
            log.warning("读 sf_tts.json 失败: %s", exc)

    port = args.port or int(conf.get("port") or 10098)
    API_KEY = args.key or conf.get("api_key") or ""
    VOICE = args.voice or conf.get("voice") or ""
    SPEED_SCALE = float(conf.get("speed_scale") or SPEED_SCALE)
    FFMPEG = str(conf.get("ffmpeg") or "")
    if not API_KEY or not VOICE:
        print("缺少 api_key / voice：请填 llm_proxy/sf_tts.json 或用 --key --voice 传入", file=sys.stderr)
        sys.exit(2)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    log.info("本地 TTS 代理已启动: http://127.0.0.1:%d/v1/audio/speech（倍速 %.2f）", port, SPEED_SCALE)
    threading.Thread(target=prewarm, daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
