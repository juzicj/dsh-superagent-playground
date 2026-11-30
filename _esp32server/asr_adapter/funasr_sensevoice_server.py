#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Minimal FunASR-compatible WebSocket ASR server backed by sherpa-onnx SenseVoice.

Protocol used by xiaozhi-esp32-server-golang (internal/domain/asr/funasr):
  1. text JSON with is_speaking=true  -> start of an utterance
  2. binary frames                    -> little-endian int16 PCM, 16 kHz mono
  3. text JSON with is_speaking=false -> end of utterance, reply with final text
"""

import argparse
import functools
import json
import logging
import os
import re
import threading
import time

import numpy as np
import sherpa_onnx
from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MODEL_DIR = os.path.normpath(
    os.path.join(
        HERE,
        "..",
        "aio",
        "xiaozhi_server-windows-amd64-v0.6.5",
        "xiaozhi-server-windows-amd64",
        "models",
        "asr",
        "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    )
)

log = logging.getLogger("asr")


class Recognizer:
    def __init__(self, model_dir, num_threads=4):
        model = os.path.join(model_dir, "model.int8.onnx")
        tokens = os.path.join(model_dir, "tokens.txt")
        if not os.path.isfile(model) or not os.path.isfile(tokens):
            raise FileNotFoundError(f"SenseVoice model not found in {model_dir}")
        self.sample_rate = 16000
        # 2026-11-17：原来是 auto，板子那头声音小/有底噪时模型会瞎猜成
        # "Yeah."、"こち." 这种外语，她就跟着跑偏。固定中文，别再让它乱猜。
        self._rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=model,
            tokens=tokens,
            num_threads=num_threads,
            use_itn=True,
            language="zh",
            debug=False,
        )
        self._lock = threading.Lock()
        log.info("SenseVoice loaded: %s", model)

    def decode(self, pcm16: bytes) -> str:
        min_bytes = int(self.sample_rate * 2 * 0.15)
        if len(pcm16) < min_bytes:
            return ""
        samples = np.frombuffer(pcm16, dtype=np.int16).astype(np.float32) / 32768.0
        with self._lock:
            stream = self._rec.create_stream()
            stream.accept_waveform(self.sample_rate, samples)
            self._rec.decode_stream(stream)
            text = stream.result.text.strip()

        # 2026-11-17：短到只有标点 / 纯外语的结果基本都是误识别（底噪、咳嗽、
        # 或者上一条 TTS 的残响）。这种别往 LLM 递，不然她就得对着 "Yeah." 硬聊。
        if text and len(text) <= 6 and not re.search(r"[\u4e00-\u9fff]", text):
            log.info("丢弃疑似误识别：%r", text)
            return ""
        return text


def handle(ws, recognizer):
    buffer = bytearray()
    wav_name = ""
    peer = getattr(ws, "remote_address", None)
    log.info("client connected: %s", peer)
    try:
        for message in ws:
            if isinstance(message, (bytes, bytearray)):
                buffer.extend(message)
                continue
            try:
                request = json.loads(message)
            except (TypeError, ValueError):
                log.warning("ignored non-JSON text frame: %r", message[:200])
                continue
            wav_name = request.get("wav_name") or wav_name
            if request.get("is_speaking", True):
                buffer = bytearray()
                continue
            started = time.time()
            text = ""
            try:
                text = recognizer.decode(bytes(buffer))
            except Exception:
                log.exception("decode failed")
            elapsed = time.time() - started
            response = {
                "text": text,
                "is_final": True,
                "wav_name": wav_name,
                "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
                "mode": "offline",
                "confidence": 1.0 if text else 0.0,
            }
            ws.send(json.dumps(response, ensure_ascii=False))
            log.info(
                "decoded %.2fs audio in %.2fs: %d chars",
                len(buffer) / (recognizer.sample_rate * 2),
                elapsed,
                len(text),
            )
            buffer = bytearray()
    except ConnectionClosed:
        pass
    except Exception:
        log.exception("connection error: %s", peer)
    finally:
        log.info("client disconnected: %s", peer)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=10096)
    parser.add_argument("--model-dir", default=DEFAULT_MODEL_DIR)
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=[
            logging.StreamHandler(),
            logging.FileHandler(os.path.join(HERE, "asr_adapter.log"), encoding="utf-8"),
        ],
    )
    recognizer = Recognizer(args.model_dir, args.threads)
    handler = functools.partial(handle, recognizer=recognizer)
    with serve(handler, args.host, args.port, max_size=None) as server:
        log.info("FunASR-compatible ASR server on ws://%s:%d/", args.host, args.port)
        server.serve_forever()


if __name__ == "__main__":
    main()
