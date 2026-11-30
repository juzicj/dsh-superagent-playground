# -*- coding: utf-8 -*-
"""
anim_pack.py —— 把 Focus Bot 的 RLE 动画头文件转成 C3 能直接怼进屏的 .bin

来源：https://github.com/Rayan7717/Focus_Bot_Desktop_Pet_Based_on_esp32C3  (MIT)
      文件：Screen_Test/<name>.h
      格式：const uint8_t frames[60][518]，每帧是 (count, value) 字节对，RLE 压到 1024 字节

源帧的真实排布（2026-11-23 用 probe 试出来的，挨个试了四种）：
      逐行、MSB 在左。即 byte = y*16 + x//8，bit 7 是这一行最左边那个像素。
      不是页寻址——所以必须转一次，否则上屏是竖条纹噪声。

输出：
  <out>/<name>.bin         60 帧 × 1024 字节，**页寻址(VLSB)顺序**，等于 oled_p 的 d.buf
  <out>/preview_<name>.png 抽 6 帧拼图，用来肉眼确认

用法：
  python anim_pack.py <src_dir> <out_dir>
"""

import os
import re
import struct
import sys
import zlib

W, H = 128, 64
PAGE = 8
FRAME = W * PAGE  # 1024


# ───────────── 极简 PNG 写出（不依赖 PIL） ─────────────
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


# ───────────── 解析 .h ─────────────
def parse_header(text):
    m = re.search(r'_frame_sizes\s*\[\s*\d+\s*\]\s*=\s*\{(.*?)\};', text, re.S)
    if not m:
        raise ValueError('找不到 frame_sizes')
    sizes = [int(x) for x in re.findall(r'\d+', m.group(1))]
    if len(sizes) != 60:
        raise ValueError('frame_sizes 数量不对：%d' % len(sizes))

    m = re.search(r'_frames\s*\[\s*\]\s*\[\s*\d+\s*\]\s*=\s*\{(.*)\};', text, re.S)
    if not m:
        raise ValueError('找不到 frames 数组')

    frames = []
    for fm in re.finditer(r'\{([^{}]*)\}', m.group(1)):
        hexes = re.findall(r'0x([0-9A-Fa-f]{2})', fm.group(1))
        frames.append(bytes(int(h, 16) for h in hexes))
    if len(frames) != 60:
        raise ValueError('帧数不对：%d' % len(frames))
    return sizes, frames


def rle_decode(comp, want=FRAME):
    out = bytearray()
    for i in range(0, len(comp) - 1, 2):
        n, v = comp[i], comp[i + 1]
        if n:
            out += bytes((v,)) * n
        if len(out) >= want:
            return bytes(out[:want])   # 最后一跑可能冲过头，截断
    if len(out) < want:
        raise ValueError('解压后只有 %d 字节，应为 %d' % (len(out), want))
    return bytes(out)


# ───────────── 行序(MSB) → 页序(VLSB) ─────────────
def row_to_vlsb(frame):
    """源帧是逐行 MSB 在左，转成 oled_p 用的页寻址顺序（bit0 = 该页最上面那行）。"""
    # 先摊成一张 128x64 的点阵
    px = bytearray(W * H)
    for y in range(H):
        base = y * 16
        for j in range(16):
            b = frame[base + j]
            if not b:
                continue
            x0 = j * 8
            for bit in range(8):
                if (b >> (7 - bit)) & 1:
                    px[y * W + x0 + bit] = 1

    # 再按页打包
    out = bytearray(FRAME)
    for p in range(PAGE):
        base = p * W
        for x in range(W):
            v = 0
            for bit in range(PAGE):
                if px[(p * 8 + bit) * W + x]:
                    v |= 1 << bit
            out[base + x] = v
    return out


def vlsb_to_gray(buf, scale=2):
    """反向渲染，用来验证 .bin 里存的确实是对的图"""
    small = bytearray(W * H)
    for p in range(PAGE):
        base = p * W
        for x in range(W):
            b = buf[base + x]
            for bit in range(PAGE):
                if (b >> bit) & 1:
                    small[(p * 8 + bit) * W + x] = 255
    out = bytearray(W * scale * H * scale)
    stride = W * scale
    for y in range(H * scale):
        sy = y // scale
        for x in range(stride):
            out[y * stride + x] = small[sy * W + x // scale]
    return out, stride


def preview(frames, name, outdir):
    picks = [0, 10, 20, 30, 40, 50]
    scale = 2
    w, h = W * scale, H * scale
    cols = len(picks)
    stride = cols * w
    canvas = bytearray(stride * h)
    for i, fi in enumerate(picks):
        g, gs = vlsb_to_gray(frames[fi], scale)
        for y in range(h):
            canvas[y * stride + i * w: y * stride + i * w + w] = g[y * gs: y * gs + w]
    write_png(os.path.join(outdir, 'preview_%s.png' % name), stride, h, canvas)


# ───────────── main ─────────────
def main():
    if len(sys.argv) < 3:
        print('usage: anim_pack.py <src_dir> <out_dir>')
        return 1
    src, outdir = sys.argv[1], sys.argv[2]
    os.makedirs(outdir, exist_ok=True)

    names = sorted(f[:-2] for f in os.listdir(src) if f.endswith('.h'))
    if not names:
        print('没有 .h 文件：%s' % src)
        return 1

    for name in names:
        with open(os.path.join(src, name + '.h'), 'r', encoding='utf-8', errors='ignore') as f:
            text = f.read()
        sizes, comp_frames = parse_header(text)

        decoded = [row_to_vlsb(rle_decode(cf[:sizes[i]]))
                   for i, cf in enumerate(comp_frames)]

        with open(os.path.join(outdir, name + '.bin'), 'wb') as f:
            f.write(b''.join(decoded))
        preview(decoded, name, outdir)
        print('%-10s 60f  rle %6d -> bin %6d bytes' % (name, sum(sizes), FRAME * 60))
    return 0


if __name__ == '__main__':
    sys.exit(main())
