# -*- coding: utf-8 -*-
"""
gif_pack.py —— 任意 GIF 转成 C3 能播的动画 .bin

参考了 QBIT 的 tools/gif2qbit.py 那个思路：与其一个个去扒别人的 .h，
不如让"任何 GIF 都能上屏"。你自己做一段 128x64 的黑白 GIF，就能塞进板子。

输出格式和 tools/anim_pack.py 完全一致：
  每帧 1024 字节，**页寻址(VLSB)顺序**，正好是 oled_p 的 d.buf。
  anim.py 会用 os.stat 算出帧数，所以帧数不用配套改代码。

用法：
  python gif_pack.py <输入.gif> <输出目录> [--name 名字] [--cutoff 128]
                     [--max 60] [--invert] [--thicken 0]

  --cutoff   灰度阈值（0-255）。默认 128，画面偏暗就调低
  --max      最多取多少帧（板子 flash 有限，一帧 1KB）
  --invert   反相（白底黑线的 GIF 用这个）
  --thicken  把线条加粗几圈（单色屏上线太细会看着发虚）

例：
  python gif_pack.py my_face.gif ../_anim_out --name my_face
"""

import os
import struct
import sys
import zlib

from PIL import Image, ImageSequence

W, H = 128, 64
PAGE = 8
FRAME = W * PAGE          # 1024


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


def fit_center(img):
    """按比例缩到能放进 128x64，居中，四周补黑"""
    w, h = img.size
    k = min(W / float(w), H / float(h))
    nw, nh = max(1, int(w * k)), max(1, int(h * k))
    small = img.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new('L', (W, H), 0)
    canvas.paste(small, ((W - nw) // 2, (H - nh) // 2))
    return canvas


def to_vlsb(bw):
    """PIL 的 1 位图 → 页寻址字节流（bit0 = 该页最上面那行）"""
    px = bw.load()
    out = bytearray(FRAME)
    for p in range(PAGE):
        base = p * W
        y0 = p * 8
        for x in range(W):
            v = 0
            for b in range(8):
                if px[x, y0 + b]:
                    v |= 1 << b
            out[base + x] = v
    return out


def thicken(bw, rounds):
    """把白像素往外扩几圈，让细线在单色屏上不至于看不清"""
    for _ in range(rounds):
        src = bw.load()
        dst = bw.copy()
        dp = dst.load()
        for y in range(H):
            for x in range(W):
                if src[x, y]:
                    continue
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = x + dx, y + dy
                    if 0 <= nx < W and 0 <= ny < H and src[nx, ny]:
                        dp[x, y] = 1
                        break
        bw = dst
    return bw


def load_gif(path, cutoff=128, max_frames=60, invert=False, thick=0):
    im = Image.open(path)
    frames = []

    def threshold(v):
        on = v >= cutoff
        if invert:
            on = not on
        return 255 if on else 0

    for f in ImageSequence.Iterator(im):
        # GIF 常有透明底，先垫一层黑再转灰度，否则透明区会变成白
        fr = f.convert('RGBA')
        bg = Image.new('RGBA', fr.size, (0, 0, 0, 255))
        bg.alpha_composite(fr)
        g = bg.convert('L')
        g = fit_center(g)
        bw = g.point(threshold, '1')
        if thick:
            bw = thicken(bw, thick)
        frames.append(bw)
        if len(frames) >= max_frames:
            break
    return frames


def preview(frames, name, outdir, picks=6):
    n = len(frames)
    idx = [int(i * (n - 1) / (picks - 1)) for i in range(picks)] if n > 1 else [0]
    scale = 2
    w, h = W * scale, H * scale
    stride = len(idx) * w
    canvas = bytearray(stride * h)
    for c, i in enumerate(idx):
        px = frames[i].load()
        for y in range(h):
            sy = y // scale
            for x in range(w):
                if px[x // scale, sy]:
                    canvas[y * stride + c * w + x] = 255
    write_png(os.path.join(outdir, 'preview_%s.png' % name), stride, h, canvas)


def main():
    args = [a for a in sys.argv[1:]]
    if len(args) < 2:
        print(__doc__)
        return 1
    src, outdir = args[0], args[1]
    name = os.path.splitext(os.path.basename(src))[0]
    cutoff, max_frames, invert, thick = 128, 60, False, 0

    i = 2
    while i < len(args):
        a = args[i]
        if a == '--name':
            name = args[i + 1]; i += 2
        elif a == '--cutoff':
            cutoff = int(args[i + 1]); i += 2
        elif a == '--max':
            max_frames = int(args[i + 1]); i += 2
        elif a == '--thicken':
            thick = int(args[i + 1]); i += 2
        elif a == '--invert':
            invert = True; i += 1
        else:
            print('不认识的参数:', a)
            return 1

    os.makedirs(outdir, exist_ok=True)
    frames = load_gif(src, cutoff, max_frames, invert, thick)
    if not frames:
        print('GIF 里没读到帧')
        return 1

    blob = b''.join(to_vlsb(f) for f in frames)
    out = os.path.join(outdir, name + '.bin')
    with open(out, 'wb') as f:
        f.write(blob)
    preview(frames, name, outdir)
    print('%s  %d 帧  %d 字节  → %s' % (name, len(frames), len(blob), out))
    print('预览：%s' % os.path.join(outdir, 'preview_%s.png' % name))
    return 0


if __name__ == '__main__':
    sys.exit(main())
