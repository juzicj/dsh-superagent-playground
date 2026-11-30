# -*- coding: utf-8 -*-
"""在电脑上把 bigclock 画出来看一眼（不用板子）。
bigclock 只用 fill_rect，所以这里给个极简 shim 就够，不需要 framebuf。
"""
import os
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, 'firmware', 'c3'))

import bigclock  # noqa: E402

W, H = 128, 64


class FB:
    def __init__(self):
        self.buf = bytearray(W * H)

    def _set(self, x, y):
        if 0 <= x < W and 0 <= y < H:
            self.buf[y * W + x] = 255

    def fill(self, c):
        v = 255 if c else 0
        for i in range(len(self.buf)):
            self.buf[i] = v

    def fill_rect(self, x, y, w, h, c=1):
        if not c:
            for yy in range(max(0, y), min(H, y + h)):
                for xx in range(max(0, x), min(W, x + w)):
                    self.buf[yy * W + xx] = 0
            return
        for yy in range(max(0, y), min(H, y + h)):
            for xx in range(max(0, x), min(W, x + w)):
                self.buf[yy * W + xx] = 255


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


def page(text):
    """模拟 CLOCK 页：顶栏线 y=11、底栏线 y=52、中间大钟"""
    fb = FB()
    fb.fill(0)
    fb.fill_rect(0, 11, W, 1, 1)      # 顶栏分隔线
    fb.fill_rect(0, 52, W, 1, 1)      # 底栏分隔线
    bigclock.draw_center(fb, text, 15, 21, 33, 4)
    return fb


def main():
    outdir = os.path.join(ROOT, '_anim_out')
    os.makedirs(outdir, exist_ok=True)

    # 上排：真实时间 下排：0-9 全digit 扫一遍看掩码对不对
    samples = ["12:34", "08:59", "0079"]
    scale = 2
    w, h = W * scale, H * scale
    stride = len(samples) * w
    canvas = bytearray(stride * h)
    for c, s in enumerate(samples):
        fb = page(s)
        for y in range(h):
            for x in range(w):
                canvas[y * stride + c * w + x] = fb.buf[(y // scale) * W + (x // scale)]

    path = os.path.join(outdir, 'preview_clock.png')
    write_png(path, stride, h, canvas)
    print('写出:', path)
    for s in samples:
        print('  %-6s 宽度 %d px' % (s, bigclock.width(s, 21, 4)))


if __name__ == '__main__':
    main()
