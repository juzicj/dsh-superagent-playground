# -*- coding: utf-8 -*-
"""
bead_extract.py —— 从拼豆图纸里抠出 52x52 的色阵，再转成 1 位色

为什么走这条路：手绘四版、原图直转两版都丑。但拼豆图纸本来就是
"人专门为低分辨率做过取舍"的像素画——用它当底稿，等于借了别人的设计。

做法：
  1. 找图纸四角的红色直角标记，定出网格范围
  2. 52x52 等分，取每格中心区域的平均颜色
  3. 转亮度，试几种二值化方案，挑最好看的
"""

import os
import sys

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

N = 52                     # 图纸格数
OUT_DIR = os.path.join(ROOT, '_anim_out')


def find_grid_box(img, ymin=120, ymax=1360):
    """红色直角标记的包围盒。

    坑：角标不是纯红，是 (230,71,91) 那种偏粉的红，g/b 都压不到 80 以下；
    顶部还有个粉红按钮、底部有红字，所以纵向上要掐一段。
    """
    w, h = img.size
    px = img.load()
    xs, ys = [], []
    for y in range(max(0, ymin), min(h, ymax)):
        for x in range(w):
            r, g, b = px[x, y][:3]
            if r > 180 and r - g > 80 and b < 140:
                xs.append(x)
                ys.append(y)
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def sample_grid(img, box):
    """每格取中心一小块的**众数颜色**，不是平均值。

    平均值会被穿过格子的浅蓝格线污染（第一版就是这么翻车的：整行整列变白）。
    众数相当于"这一格里最多的那个颜色"，格线再细也翻不了盘。
    """
    x0, y0, x1, y1 = box
    cw = (x1 - x0) / float(N)
    ch = (y1 - y0) / float(N)
    px = img.load()
    grid = []
    for gy in range(N):
        row = []
        for gx in range(N):
            cx = int(x0 + (gx + 0.5) * cw)
            cy = int(y0 + (gy + 0.5) * ch)
            rx = max(2, int(cw * 0.30))
            ry = max(2, int(ch * 0.30))
            buckets = {}
            for y in range(cy - ry, cy + ry + 1):
                for x in range(cx - rx, cx + rx + 1):
                    r, g, b = px[x, y][:3]
                    k = (r // 24, g // 24, b // 24)
                    e = buckets.get(k)
                    if e is None:
                        buckets[k] = [r, g, b, 1]
                    else:
                        e[0] += r
                        e[1] += g
                        e[2] += b
                        e[3] += 1
            k, e = max(buckets.items(), key=lambda kv: kv[1][3])
            row.append((e[0] // e[3], e[1] // e[3], e[2] // e[3]))
        grid.append(row)
    return grid


def edge_bits(grid, thresh):
    """色阵的边缘检测：相邻两格亮度差够大就点亮点。

    像素画是大片平涂，所以边缘正好落在"头发/皮肤/裙子"的交界上，
    出来就是一版干净的像素线稿——比从照片里提线干净得多。
    """
    bits = [[0] * N for _ in range(N)]
    L = [[lum(c) for c in row] for row in grid]
    for y in range(N):
        for x in range(N):
            v = L[y][x]
            hit = False
            if x + 1 < N and abs(L[y][x + 1] - v) > thresh:
                hit = True
            if y + 1 < N and abs(L[y + 1][x] - v) > thresh:
                hit = True
            if x > 0 and abs(L[y][x - 1] - v) > thresh:
                hit = True
            if y > 0 and abs(L[y - 1][x] - v) > thresh:
                hit = True
            if hit and not is_empty(grid[y][x]):
                bits[y][x] = 1
    return bits


def lum(c):
    return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]


def is_empty(c):
    """图纸上没有豆子的格子是接近纯白 / 浅灰"""
    return c[0] > 235 and c[1] > 235 and c[2] > 235


def to_bits(grid, mode, thresh):
    bits = []
    for row in grid:
        r = []
        for c in row:
            if is_empty(c):
                r.append(0)
                continue
            L = lum(c)
            if mode == 'any':
                r.append(1)
            elif mode == 'bright':
                r.append(1 if L >= thresh else 0)
            elif mode == 'dark':
                r.append(1 if L < thresh else 0)
        bits.append(r)
    return bits


def write_png(path, bits, scale=4, pad=0):
    """bits: 52x52 → 输出带黑底的白点预览"""
    h = len(bits)
    w = len(bits[0])
    W, H = (w + pad * 2) * scale, (h + pad * 2) * scale
    import struct
    import zlib
    gray = bytearray(W * H)
    for y in range(h):
        for x in range(w):
            if bits[y][x]:
                for dy in range(scale):
                    for dx in range(scale):
                        px = (x + pad) * scale + dx
                        py = (y + pad) * scale + dy
                        gray[py * W + px] = 255
    raw = bytearray()
    for y in range(H):
        raw.append(0)
        raw += gray[y * W:(y + 1) * W]

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 0, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def main():
    src = sys.argv[1]
    img = Image.open(src).convert('RGB')
    box = find_grid_box(img)
    if not box:
        print('没找到红色角标，没法定位网格')
        return 1
    print('网格范围:', box, '格子大小: %.1f x %.1f' %
          ((box[2] - box[0]) / float(N), (box[3] - box[1]) / float(N)))

    grid = sample_grid(img, box)

    # 统计一下抠出来的颜色，确认没歪
    from collections import Counter
    cnt = Counter()
    for row in grid:
        for c in row:
            if not is_empty(c):
                cnt[(c[0] // 32 * 32, c[1] // 32 * 32, c[2] // 32 * 32)] += 1
    print('非空格子 %d 个，主要颜色:' % sum(cnt.values()))
    for c, n in cnt.most_common(6):
        print('   rgb%-16s %d' % (str(c), n))

    os.makedirs(OUT_DIR, exist_ok=True)
    for t in (18, 26, 34, 45):
        b = edge_bits(grid, t)
        write_png(os.path.join(OUT_DIR, 'bead_edge%d.png' % t), b, 4, 2)
        print('写出 bead_edge%d.png  亮点 %d' % (t, sum(sum(r) for r in b)))

    # 存一份原始色阵，后面调参不用重抠
    import json
    with open(os.path.join(OUT_DIR, 'bead_grid.json'), 'w') as f:
        json.dump(grid, f)
    print('色阵已存 bead_grid.json')
    return 0


if __name__ == '__main__':
    sys.exit(main())
