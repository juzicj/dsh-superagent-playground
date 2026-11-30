# -*- coding: utf-8 -*-
"""
bead_bake.py —— 把拼豆图纸的 52x52 色阵烘成 firmware/c3/doll.py

2026-11-26 的最终方案（试了 8 版之后）：
  手绘、原图直转、提线稿全部丑。最后用拼豆图纸——那本来就是
  有人专门为低分辨率做过取舍的像素画。
  把图纸的色阵抠出来，取"最暗的那一档"（dark<78），正好是画师
  画的那圈描边：呆毛、蕾丝发带、长发轮廓、眼睛全在线上。

  52x52 放在 128x64 屏上按 1:1 居中，不放大——像素画放大就糊。

用法：
  python bead_bake.py [--thresh 78]
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import bead_extract as be  # noqa: E402

OUT_PY = os.path.join(ROOT, 'firmware', 'c3', 'doll.py')
GRID_JSON = os.path.join(ROOT, '_anim_out', 'bead_grid.json')


def emit(bits, path):
    h = len(bits)
    w = len(bits[0])
    pts = [(x, y) for y in range(h) for x in range(w) if bits[y][x]]
    with open(path, 'w', encoding='utf-8') as f:
        f.write('# doll.py —— 大肥鱼（%dx%d 像素画，1 位色）\n' % (w, h))
        f.write('# 来源：拼豆图纸 52x52/18 色，抠色阵后取最暗一档当描边。\n')
        f.write('# 由 tools/bead_bake.py 生成，别手改；改源图或阈值再跑一遍。\n')
        f.write('# ROWS 里 # 是亮、. 是灭，个别像素想微调可以手改。\n\n')
        f.write('W, H = %d, %d\n\n' % (w, h))
        f.write('ROWS = [\n')
        for y in range(h):
            f.write('    "%s",\n' % ''.join('#' if bits[y][x] else '.' for x in range(w)))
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
        f.write('def draw(fb, cx=64, cy=32, c=1):\n')
        f.write('    """以 (cx, cy) 为中心画她。默认正好在 128x64 屏中央"""\n')
        f.write('    ox = cx - W // 2\n')
        f.write('    oy = cy - H // 2\n')
        f.write('    for px, py in _PTS:\n')
        f.write('        fb.pixel(ox + px, oy + py, c)\n')
    print('写出:', path)
    print('  %dx%d，亮点 %d 个' % (w, h, len(pts)))


def downscale(bits, size):
    """等比缩小（最近邻）。像素画只在这一步会掉细节，所以尽量一次到位。"""
    n = len(bits)
    if size >= n:
        return bits
    out = [[0] * size for _ in range(size)]
    for y in range(size):
        sy = int((y + 0.5) * n / size)
        for x in range(size):
            sx = int((x + 0.5) * n / size)
            out[y][x] = bits[sy][sx]
    return out


def main():
    thresh = 78
    size = 0
    args = sys.argv[1:]
    if '--thresh' in args:
        thresh = int(args[args.index('--thresh') + 1])
    if '--size' in args:
        size = int(args[args.index('--size') + 1])

    if not os.path.exists(GRID_JSON):
        print('没有色阵，先跑 tools/bead_extract.py')
        return 1
    grid = json.load(open(GRID_JSON))
    grid = [[tuple(c) for c in row] for row in grid]

    bits = be.to_bits(grid, 'dark', thresh)
    if size:
        bits = downscale(bits, size)
    emit(bits, OUT_PY)
    be.write_png(os.path.join(ROOT, '_anim_out', 'doll_bead.png'), bits, 5, 2)
    print('预览:', os.path.join(ROOT, '_anim_out', 'doll_bead.png'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
