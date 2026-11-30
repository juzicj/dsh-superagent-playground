#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Emulate a xiaozhi ESP32 device against the local WebSocket server.

Sends a text "detect" message, prints every server message, saves the
returned Opus audio as a WAV file so the voice can be checked by ear.
"""

import argparse
import json
import os
import time
import wave

import av
import numpy as np
from websockets.sync.client import connect

OPUS_HEAD = (
    b"OpusHead"
    + bytes([1, 1])
    + (312).to_bytes(2, "little")
    + (16000).to_bytes(4, "little")
    + (0).to_bytes(2, "little")
    + bytes([0])
)


def decode_opus(packets, sample_rate):
    if not packets:
        return np.zeros(0, dtype=np.int16), sample_rate
    ctx = av.CodecContext.create("opus", "r")
    ctx.sample_rate = sample_rate
    ctx.layout = "mono"
    ctx.extradata = OPUS_HEAD
    ctx.open()
    chunks = []
    for packet in packets:
        try:
            frames = ctx.decode(av.Packet(packet))
        except Exception:
            continue
        for frame in frames:
            arr = frame.to_ndarray()
            if arr.ndim > 1:
                arr = arr[0]
            chunks.append(arr.astype(np.int16))
    if not chunks:
        return np.zeros(0, dtype=np.int16), sample_rate
    return np.concatenate(chunks), sample_rate


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="ws://127.0.0.1:8989/xiaozhi/v1/")
    parser.add_argument("--device-id", default="00:00:00:00:00:00")
    parser.add_argument("--text", default="在吗，今天有点烦")
    parser.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "reply.wav"))
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args()

    try:
        import sys
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    headers = {
        "Device-Id": args.device_id,
        "Client-Id": "test-client-1",
        "Protocol-Version": "1",
        "Authorization": "Bearer ",
    }
    audio = []
    transcript = []
    sample_rate = 16000
    tts_stopped = False
    with connect(args.url, additional_headers=headers, max_size=None) as ws:
        ws.send(json.dumps({
            "type": "hello",
            "version": 1,
            "transport": "websocket",
            "features": {},
            "audio_params": {"format": "opus", "sample_rate": 16000, "channels": 1, "frame_duration": 60},
        }))
        deadline = time.time() + args.timeout
        sent = False
        while time.time() < deadline and not tts_stopped:
            try:
                message = ws.recv(timeout=5)
            except TimeoutError:
                if not sent:
                    ws.send(json.dumps({"type": "listen", "device_id": args.device_id,
                                        "state": "detect", "text": args.text}))
                    sent = True
                continue
            if isinstance(message, bytes):
                audio.append(message)
                continue
            print("<<", message)
            transcript.append(message)
            try:
                data = json.loads(message)
            except ValueError:
                continue
            if data.get("type") == "hello" and not sent:
                ws.send(json.dumps({"type": "listen", "device_id": args.device_id,
                                    "state": "detect", "text": args.text}))
                sent = True
            if data.get("type") == "tts":
                if data.get("state") == "start" and data.get("audio_params"):
                    sample_rate = int(data["audio_params"].get("sample_rate") or 16000)
                if data.get("state") == "stop":
                    tts_stopped = True

    pcm, rate = decode_opus(audio, sample_rate)
    log_path = os.path.join(os.path.dirname(os.path.abspath(args.out)), "reply_messages.txt")
    with open(log_path, "w", encoding="utf-8") as f:
        f.write("\n".join(transcript))
    print("messages saved:", log_path)
    print(f"opus frames={len(audio)} decoded_samples={len(pcm)} rate={rate}")
    if len(pcm):
        with wave.open(args.out, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(pcm.tobytes())
        print("saved:", args.out)


if __name__ == "__main__":
    main()
