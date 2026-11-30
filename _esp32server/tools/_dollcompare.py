# -*- coding: utf-8 -*-
"""把 pixel.py 现在的点阵小人渲染出来，和我新画的并排比较。"""
import os
import re
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import _dollbuild as db  # noqa: E402

W, H = 128, 64


def read_pixel_rows():
    path = os.path.join(ROOT, 'firmware', 'c3', 'pixel.py')
    text = open(path, encoding='utf-8').read()
    m = re.search(r'BASE\s*=\s*\[(.*?)\]', text, re.S)
    rows = re.findall(r'"([.# ]*)"', m.group(1))
    return [r for r in rows if r]


def write_png(path, width, height, gray):
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        raw += gray[y * width:(y + 1) * width]

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 0, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def sheet(mine):
    rows = read_pixel_rows()
    sh, sw = len(rows), max(len(r) for r in rows)

    scale = 4
    cell_w, cell_h = W * scale, H * scale
    out_w = cell_w
    out_h = cell_h * 2 + 8
    canvas = bytearray(out_w * out_h)

    # 上：现有 pixel.py 的小人（居中）
    ox = (W - sw) // 2
    oy = (H - sh) // 2
    for y in range(sh):
        for x in range(sw):
            if rows[y][x] == '#':
                for dy in range(scale):
                    for dx in range(scale):
                        px = (ox + x) * scale + dx
                        py = (oy + y) * scale + dy
                        canvas[py * out_w + px] = 255

    # 下：新手绘
    for y in range(H):
        for x in range(W):
            if mine.px[y * W + x]:
                for dy in range(scale):
                    for dx in range(scale):
                        canvas[(cell_h + 8 + y * scale + dy) * out_w + x * scale + dx] = 255

    out = os.path.join(ROOT, '_anim_out', 'doll_compare.png')
    write_png(out, out_w, out_h, canvas)
    print('写出:', out, '上=现有 pixel.py，下=手绘新版')


if __name__ == '__main__':
    c = db.Canvas()
    db.draw(c)
    sheet(c)
