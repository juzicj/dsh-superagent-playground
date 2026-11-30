# -*- coding: utf-8 -*-
"""试四种字节排布，看哪个能出脸。"""
import os
import sys
import struct
import zlib

W, H = 128, 64
FRAME = 1024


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
    open(path, 'wb').write(png)


def render(frame, layout, bitrev):
    buf = bytearray(W * H)
    if layout == 'page':
        for p in range(8):
            for x in range(W):
                b = frame[p * W + x]
                for bit in range(8):
                    idx = (7 - bit) if bitrev else bit
                    if (b >> idx) & 1:
                        y = p * 8 + bit
                        buf[y * W + x] = 255
    else:  # row
        for y in range(H):
            for j in range(16):
                b = frame[y * 16 + j]
                for bit in range(8):
                    idx = (7 - bit) if bitrev else bit
                    if (b >> idx) & 1:
                        x = j * 8 + bit
                        buf[y * W + x] = 255
    return buf


def main():
    src, out = sys.argv[1], sys.argv[2]
    blob = open(os.path.join(src, 'happy.bin'), 'rb').read()
    frame = blob[0:FRAME]
    frame2 = blob[30 * FRAME:31 * FRAME]

    variants = [
        ('page lsb', 'page', False),
        ('page msb', 'page', True),
        ('row  lsb', 'row', False),
        ('row  msb', 'row', True),
    ]
    scale = 2
    w, h = W * scale, H * scale
    cols, rows = len(variants), 2
    stride = cols * w
    canvas = bytearray(stride * rows * h)
    for r, fr in enumerate((frame, frame2)):
        for c, (_n, lay, rev) in enumerate(variants):
            g = render(fr, lay, rev)
            for y in range(h):
                for x in range(w):
                    canvas[(r * h + y) * stride + c * w + x] = g[(y // scale) * W + (x // scale)]
    write_png(os.path.join(out, 'probe.png'), stride, rows * h, canvas)
    print('cols = page-lsb | page-msb | row-lsb | row-msb   (row1 = frame0, row2 = frame30)')


if __name__ == '__main__':
    main()
