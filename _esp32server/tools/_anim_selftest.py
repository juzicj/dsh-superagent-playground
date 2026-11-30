# -*- coding: utf-8 -*-
"""在电脑上跑一遍 anim.py 的真代码，确认 seek/readinto 和帧数算得对。
用的是板上同一份 anim.py，所以这里过了，板子上的读取路径就没错。"""
import os
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, 'firmware', 'c3'))

import anim  # noqa: E402

W, H = 128, 64


def write_png(path, width, height, gray):
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        raw += gray[y * width:(y + 1) * width]

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 0, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def vlsb_to_gray(buf, scale=1):
    small = bytearray(W * H)
    for p in range(8):
        for x in range(W):
            b = buf[p * W + x]
            for bit in range(8):
                if (b >> bit) & 1:
                    small[(p * 8 + bit) * W + x] = 255
    if scale == 1:
        return small, W
    stride = W * scale
    out = bytearray(stride * H * scale)
    for y in range(H * scale):
        sy = y // scale
        for x in range(stride):
            out[y * stride + x] = small[sy * W + x // scale]
    return out, stride


def main():
    outdir = os.path.join(ROOT, '_anim_out')
    anim.load(outdir)
    print('加载到:', anim.names())

    picks = (0, 15, 30, 45)
    buf = bytearray(1024)
    rows = []
    for name in anim.names():
        clip = anim.CLIPS[name]
        print('%-8s n=%d fps=%d' % (name, clip.n, clip.fps))
        row = []
        for i in picks:
            clip.read(i, buf)
            g, stride = vlsb_to_gray(buf, scale=2)
            row.append((g, stride))
        rows.append(row)

    if not rows:
        print('没有动画')
        return 1

    cell_w = rows[0][0][1]
    cell_h = H * 2
    cols = len(picks)
    stride = cols * cell_w
    canvas = bytearray(stride * len(rows) * cell_h)
    for r, row in enumerate(rows):
        for c, (g, gs) in enumerate(row):
            for y in range(cell_h):
                dst = (r * cell_h + y) * stride + c * cell_w
                canvas[dst:dst + cell_w] = g[y * gs:y * gs + cell_w]
    path = os.path.join(outdir, 'selftest.png')
    write_png(path, stride, len(rows) * cell_h, canvas)
    print('写出:', path)
    return 0


if __name__ == '__main__':
    sys.exit(main())
