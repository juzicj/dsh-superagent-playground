# -*- coding: utf-8 -*-
"""在拉伸裁切的基础上做清理：去掉孤立噪点、把断掉的线接上。"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

W, H = 128, 64


def to_grid(img, box, cutoff):
    w, h = img.size
    x0, y0, x1, y1 = [int(v * (w if i % 2 == 0 else h)) for i, v in enumerate(box)]
    part = img.crop((x0, y0, x1, y1)).resize((W, H), Image.LANCZOS).convert('L')
    px = part.load()
    g = [[1 if px[x, y] < cutoff else 0 for x in range(W)] for y in range(H)]
    return g


def neighbors(g, x, y):
    n = 0
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dx == 0 and dy == 0:
                continue
            nx, ny = x + dx, y + dy
            if 0 <= nx < W and 0 <= ny < H and g[ny][nx]:
                n += 1
    return n


def despeckle(g, need=2):
    out = [[0] * W for _ in range(H)]
    for y in range(H):
        for x in range(W):
            if g[y][x] and neighbors(g, x, y) >= need:
                out[y][x] = 1
    return out


def dilate(g):
    out = [[0] * W for _ in range(H)]
    for y in range(H):
        for x in range(W):
            if g[y][x]:
                out[y][x] = 1
                continue
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                nx, ny = x + dx, y + dy
                if 0 <= nx < W and 0 <= ny < H and g[ny][nx]:
                    out[y][x] = 1
                    break
    return out


def panel(g, label, scale=3):
    img = Image.new('RGB', (W, H), (0, 0, 0))
    px = img.load()
    for y in range(H):
        for x in range(W):
            if g[y][x]:
                px[x, y] = (255, 255, 255)
    big = img.resize((W * scale, H * scale), Image.NEAREST)
    out = Image.new('RGB', (W * scale, H * scale + 18), (20, 20, 20))
    out.paste(big, (0, 18))
    ImageDraw.Draw(out).text((4, 3), label, fill=(255, 220, 120))
    return out


def main():
    src = sys.argv[1]
    img = Image.open(src).convert('RGB')
    bust = (0.02, 0.05, 0.98, 0.62)

    raw75 = to_grid(img, bust, 75)
    raw85 = to_grid(img, bust, 85)

    items = [
        panel(raw75, 'A raw<75'),
        panel(despeckle(raw75), 'B <75 +despeckle'),
        panel(dilate(despeckle(raw75)), 'C <75 +despeckle +dilate'),
        panel(dilate(despeckle(raw85)), 'D <85 +despeckle +dilate'),
    ]

    cols = 2
    pw, ph = items[0].size
    rows = (len(items) + cols - 1) // cols
    sheet = Image.new('RGB', (pw * cols + 8, ph * rows + 8), (10, 10, 10))
    for i, v in enumerate(items):
        sheet.paste(v, ((i % cols) * (pw + 8), (i // cols) * (ph + 8)))

    out = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       '_anim_out', 'line_test3.png')
    sheet.save(out)
    print('写出:', out)


if __name__ == '__main__':
    main()
