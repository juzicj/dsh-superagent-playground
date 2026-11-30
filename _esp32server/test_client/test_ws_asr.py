#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Send a WAV file as Opus frames to the local xiaozhi server and read back the reply."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import wave

import av
import numpy as np
from websockets.sync.client import connect


def opus_frames(pcm: np.ndarray, frame_samples=2880):
    # libopus encodes at 48 kHz internally; feed 48 kHz frames so that the
    # server-side 16 kHz decoder receives real 60 ms frames (960 samples).
    if len(pcm):
        src = np.arange(len(pcm), dtype=np.float64)
        dst = np.arange(0, len(pcm), 1.0 / 3.0)
        pcm = np.interp(dst, src, pcm.astype(np.float64)).astype(np.int16)
    ctx = av.CodecContext.create("libopus", "w")
    ctx.sample_rate = 48000
    ctx.layout = "mono"
    ctx.format = "s16"
    ctx.bit_rate = 24000
    ctx.options = {"dtx": "0", "application": "voip"}
    ctx.open()
    packets = []
    for i in range(0, len(pcm), frame_samples):
        chunk = pcm[i:i + frame_samples]
        if len(chunk) < frame_samples:
            chunk = np.pad(chunk, (0, frame_samples - len(chunk)))
        frame = av.AudioFrame(format="s16", layout="mono", samples=frame_samples)
        frame.sample_rate = 48000
        frame.planes[0].update(chunk.astype(np.int16).tobytes())
        for packet in ctx.encode(frame):
            packets.append(bytes(packet))
    for packet in ctx.encode(None):
        packets.append(bytes(packet))
    return packets


def opus_frames_ffmpeg(wav_path, frame_duration=60):
    tmp = os.path.join(tempfile.gettempdir(), "xz_test_opus.ogg")
    subprocess.run([
        "ffmpeg", "-y", "-loglevel", "error", "-i", wav_path,
        "-c:a", "libopus", "-b:a", "24k", "-ar", "16000", "-ac", "1",
        "-frame_duration", str(frame_duration), "-application", "voip", tmp,
    ], check=True)
    data = open(tmp, "rb").read()
    packets, packet, pos = [], bytearray(), 0
    while True:
        idx = data.find(b"OggS", pos)
        if idx < 0:
            break
        nsegs = data[idx + 26]
        lacing = data[idx + 27: idx + 27 + nsegs]
        payload = idx + 27 + nsegs
        for seg in lacing:
            packet.extend(data[payload: payload + seg])
            payload += seg
            if seg < 255:
                if packet and not bytes(packet).startswith((b"OpusHead", b"OpusTags")):
                    packets.append(bytes(packet))
                packet = bytearray()
        pos = payload
    return packets


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--wav", default=r"C:\Users\YOUR_USER\AppData\Local\Temp\asr_test.wav")
    parser.add_argument("--url", default="ws://127.0.0.1:8989/xiaozhi/v1/")
    parser.add_argument("--device-id", default="00:00:00:00:00:00")
    parser.add_argument("--silence", type=float, default=1.2)
    parser.add_argument("--timeout", type=float, default=45.0)
    args = parser.parse_args()

    sys.stdout.reconfigure(encoding="utf-8")
    with wave.open(args.wav, "rb") as w:
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    print("wav seconds:", len(pcm) / 16000)
    frames = opus_frames_ffmpeg(args.wav)
    silence_pcm = np.zeros(int(args.silence * 16000), dtype=np.int16)
    with wave.open(os.path.join(tempfile.gettempdir(), "xz_silence.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(silence_pcm.tobytes())
    silence = opus_frames_ffmpeg(os.path.join(tempfile.gettempdir(), "xz_silence.wav"))
    print("opus packets:", len(frames) + len(silence))

    messages = []
    with connect(args.url, additional_headers={
        "Device-Id": args.device_id,
        "Client-Id": "test-asr-client",
        "Protocol-Version": "1",
    }, max_size=None) as ws:
        ws.send(json.dumps({"type": "hello", "version": 1, "transport": "websocket",
                            "features": {},
                            "audio_params": {"format": "opus", "sample_rate": 16000,
                                             "channels": 1, "frame_duration": 60}}))
        first = ws.recv(timeout=10)
        messages.append(first)
        print("<<", first)
        ws.send(json.dumps({"type": "listen", "device_id": args.device_id,
                            "state": "start", "mode": "auto"}))
        for packet in frames + silence:
            ws.send(packet)
            time.sleep(0.06)
        time.sleep(0.3)
        deadline = time.time() + args.timeout
        while time.time() < deadline:
            try:
                msg = ws.recv(timeout=4)
            except TimeoutError:
                break
            if isinstance(msg, bytes):
                continue
            print("<<", msg)
            messages.append(msg)
            data = json.loads(msg)
            if data.get("type") == "tts" and data.get("state") == "stop":
                break

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "asr_messages.txt")
    with open(out, "w", encoding="utf-8") as f:
        f.write("\n".join(messages))
    print("saved:", out)


if __name__ == "__main__":
    main()
