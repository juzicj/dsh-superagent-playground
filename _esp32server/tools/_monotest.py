# -*- coding: utf-8 -*-
"""把人物图按几种方案转成 128x64 单色，拼成对照图看谁还能认出来。"""
import os
import sys

from PIL import Image, ImageDraw, ImageOps

W, H = 128, 64


def to_mono(img, invert=False, cutoff=110, dither=False):
    g = img.convert('L')
    if dither:
        bw = g.convert('1', dither=Image.FLOYDSTEINBERG)
    else:
        bw = g.point(lambda v: 255 if v >= cutoff else 0, '1')
    if invert:
        bw = ImageOps.invert(bw.convert('L')).convert('1')
    return bw


def fit(img, box_w, box_h, bg=255):
    w, h = img.size
    k = min(box_w / float(w), box_h / float(h))
    nw, nh = max(1, int(w * k)), max(1, int(h * k))
    small = img.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new('RGB', (W, H), (bg, bg, bg))
    canvas.paste(small, ((W - nw) // 2, (H - nh) // 2))
    return canvas


def crop_head(img):
    """按比例裁头部：原图人物大致在中间，头在上 45%"""
    w, h = img.size
    return img.crop((int(w * 0.08), int(h * 0.02), int(w * 0.92), int(h * 0.52)))


def panel(bw, label):
    """单色图 → 带标签的预览块（黑底白线，和屏上一致）"""
    img = Image.new('RGB', (W, H), (0, 0, 0))
    img.paste(Image.merge('RGB', [bw.convert('L')] * 3), (0, 0))
    scale = 3
    big = img.resize((W * scale, H * scale), Image.NEAREST)
    out = Image.new('RGB', (W * scale, H * scale + 18), (20, 20, 20))
    out.paste(big, (0, 18))
    ImageDraw.Draw(out).text((4, 3), label, fill=(255, 220, 120))
    return out


def main():
    src = sys.argv[1]
    img = Image.open(src).convert('RGB')

    variants = []

    # 1 全图 + 阈值 + 反相（暗处发光，看起来像线稿）
    full = fit(img, W, H)
    variants.append((panel(to_mono(full, invert=True), '1 full / invert'), '全图·暗处发光'))

    # 2 全图 + 抖动（保留明暗，但会成噪点）
    variants.append((panel(to_mono(full, dither=True), '2 full / dither'), '全图·抖动'))

    # 3 头部 + 阈值 + 反相
    head = fit(crop_head(img), W, H)
    variants.append((panel(to_mono(head, invert=True), '3 head / invert'), '只取头·线稿'))

    # 4 头部 + 抖动
    variants.append((panel(to_mono(head, dither=True), '4 head / dither'), '只取头·抖动'))

    cols, rows = 2, 2
    pw, ph = variants[0][0].size
    sheet = Image.new('RGB', (pw * cols + 8, ph * rows + 8), (10, 10, 10))
    for i, (v, _) in enumerate(variants):
        x = (i % cols) * (pw + 8)
        y = (i // cols) * (ph + 8)
        sheet.paste(v, (x, y))

    outdir = os.path.dirname(os.path.abspath(__file__))
    out = os.path.join(os.path.dirname(outdir), '_anim_out', 'mono_test.png')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    sheet.save(out)
    print('写出:', out, sheet.size)


if __name__ == '__main__':
    main()
