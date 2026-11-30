# -*- coding: utf-8 -*-
"""
doll_bake.py —— 把人物图烘成 firmware/c3/doll.py（128x64 单色）

2026-11-26 的结论：
  手绘盲画了四版都不像。最像的做法是**别画**——直接拿原图：
    裁头部 → 横向拉伸到 128x64 → 只留最暗的描边 → 清孤立噪点
  再做一步关键处理：**眼睛填白**。单色屏上黑瞳孔和黑背景分不开，
  只画眼轮廓的话整只眼会消失；把眼睛区域填实、高光留黑，才有神。

裁切框按比例给，换图只要重跑一遍。
用法：
  python doll_bake.py [源图] [--cutoff 75] [--need 2]
"""

import os
import sys

from PIL import Image

W, H = 128, 64

BOX = (0.02, 0.05, 0.98, 0.62)   # 上到呆毛，下到肩膀
# 眼睛：(中心x, 中心y, 横半径, 竖半径)。量出来的，换图要重新量。
EYES = ((49, 40, 8, 6), (81, 40, 8, 6))

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DEFAULT_SRC = os.path.join(ROOT, 'refs', 'dafeiyu.png')
OUT_PY = os.path.join(ROOT, 'firmware', 'c3', 'doll.py')


def crop_gray(src):
    img = Image.open(src).convert('RGB')
    w, h = img.size
    x0, y0, x1, y1 = [int(v * (w if i % 2 == 0 else h)) for i, v in enumerate(BOX)]
    part = img.crop((x0, y0, x1, y1)).resize((W, H), Image.LANCZOS).convert('L')
    px = part.load()
    return [[px[x, y] for x in range(W)] for y in range(H)]


def find_eyes(gray):
    """眼睛位置是量出来的，不是自动找的。

    自动找失败过：这块图上头发和眼睛的暗部会连成一大片连通域，
    按面积筛根本挑不出来。所以直接按坐标写死 —— 换图要重新量一次。
    量法：把 128x64 的图放大，叠一层 16 像素网格，读眼睛中心的坐标。
    """
    return EYES


def fill_eyes(grid, gray, blobs):
    """把眼睛填实，再在左上角挖一个高光洞"""
    for cx, cy, rx, ry in blobs:
        for y in range(max(0, cy - ry), min(H, cy + ry + 1)):
            for x in range(max(0, cx - rx), min(W, cx + rx + 1)):
                dx = (x - cx) / float(rx)
                dy = (y - cy) / float(ry)
                if dx * dx + dy * dy <= 1.0:
                    grid[y][x] = 1
        # 高光：左上偏一点，3x3 挖空
        hx, hy = cx - rx // 3, cy - ry // 2
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                nx, ny = hx + dx, hy + dy
                if 0 <= nx < W and 0 <= ny < H:
                    grid[ny][nx] = 0
    return grid


def despeckle(g, need=2):
    out = [[0] * W for _ in range(H)]
    for y in range(H):
        for x in range(W):
            if not g[y][x]:
                continue
            n = 0
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    nx, ny = x + dx, y + dy
                    if 0 <= nx < W and 0 <= ny < H and g[ny][nx]:
                        n += 1
            if n >= need:
                out[y][x] = 1
    return out


def emit(g, path):
    pts = [(x, y) for y in range(H) for x in range(W) if g[y][x]]
    with open(path, 'w', encoding='utf-8') as f:
        f.write('# doll.py —— 大肥鱼（%dx%d 线稿，1 位色）\n' % (W, H))
        f.write('# 由 tools/doll_bake.py 从 refs/dafeiyu.png 生成。别手改，改源图重跑。\n')
        f.write('# 做法：裁头部→横向拉伸→留最暗描边→去噪点→眼睛填白留高光。\n\n')
        f.write('W, H = %d, %d\n\n' % (W, H))
        f.write('ROWS = [\n')
        for y in range(H):
            f.write('    "%s",\n' % ''.join('#' if g[y][x] else '.' for x in range(W)))
        f.write(']\n\n')
        f.write('_PTS = (\n')
        line = '    '
        for (x, y) in pts:
            item = '(%d,%d),' % (x, y)
            if len(line) + len(item) > 92:
                f.write(line + '\n')
                line = '    '
            line += item
        if line.strip():
            f.write(line + '\n')
        f.write(')\n\n\n')
        f.write('def draw(fb, x=0, y=0, c=1):\n')
        f.write('    """整屏画她（立绘本身就是 128x64，所以默认落在 (0,0)）"""\n')
        f.write('    for px, py in _PTS:\n')
        f.write('        fb.pixel(x + px, y + py, c)\n')
    print('写出:', path)
    print('  亮点 %d 个（%.0f%%）' % (len(pts), 100.0 * len(pts) / (W * H)))


def preview(g, path):
    import struct
    import zlib
    scale = 4
    w, h = W * scale, H * scale
    gray = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            gray[y * w + x] = 255 if g[y // scale][x // scale] else 0
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += gray[y * w:(y + 1) * w]

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 0, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)
    print('预览:', path)


def main():
    src = DEFAULT_SRC
    cutoff, need = 75, 2
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == '--cutoff':
            cutoff = int(args[i + 1]); i += 2
        elif args[i] == '--need':
            need = int(args[i + 1]); i += 2
        else:
            src = args[i]; i += 1

    if not os.path.exists(src):
        print('找不到源图:', src)
        return 1

    gray = crop_gray(src)
    grid = [[1 if gray[y][x] < cutoff else 0 for x in range(W)] for y in range(H)]
    grid = despeckle(grid, need)

    blobs = find_eyes(gray)
    print('眼睛坐标: %s' % (list(blobs),))
    grid = fill_eyes(grid, gray, blobs)

    emit(grid, OUT_PY)
    preview(grid, os.path.join(ROOT, '_anim_out', 'doll_preview.png'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
