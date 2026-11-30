# -*- coding: utf-8 -*-
"""从原图里只抠"最暗的描边"，看能不能直接得到线稿。"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageOps

W, H = 128, 64


def fit_into(img, bw, bh, bg=255):
    w, h = img.size
    k = min(bw / float(w), bh / float(h))
    nw, nh = max(1, int(w * k)), max(1, int(h * k))
    small = img.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new('RGB', (bw, bh), (bg, bg, bg))
    canvas.paste(small, ((bw - nw) // 2, (bh - nh) // 2))
    return canvas


def dark_lines(img, cutoff):
    """只保留比 cutoff 更暗的像素 → 白底黑线"""
    g = img.convert('L')
    return g.point(lambda v: 0 if v < cutoff else 255, 'L').convert('1')


def panel(bw, label, scale=3):
    img = Image.new('RGB', (W, H), (0, 0, 0))
    img.paste(Image.merge('RGB', [bw.convert('L')] * 3), (0, 0))
    big = img.resize((W * scale, H * scale), Image.NEAREST)
    out = Image.new('RGB', (W * scale, H * scale + 18), (20, 20, 20))
    out.paste(big, (0, 18))
    ImageDraw.Draw(out).text((4, 3), label, fill=(255, 220, 120))
    return out


def main():
    src = sys.argv[1]
    img = Image.open(src).convert('RGB')
    w, h = img.size

    head = img.crop((int(w * 0.10), int(h * 0.03), int(w * 0.90), int(h * 0.53)))
    face = img.crop((int(w * 0.16), int(h * 0.12), int(w * 0.84), int(h * 0.42)))

    variants = []
    for cutoff in (45, 70, 95):
        variants.append((panel(dark_lines(fit_into(head, W, H), cutoff),
                               'head dark<%d' % cutoff), None))
    for cutoff in (70, 95):
        variants.append((panel(dark_lines(fit_into(face, W, H), cutoff),
                               'face dark<%d' % cutoff), None))
    # 多一个加粗版：把线加粗一圈
    fat = dark_lines(fit_into(head, W, H), 70).convert('L').filter(ImageFilter.MinFilter(3))
    variants.append((panel(fat.convert('1'), 'head dark<70 fat'), None))

    cols = 2
    pw, ph = variants[0][0].size
    rows = (len(variants) + cols - 1) // cols
    sheet = Image.new('RGB', (pw * cols + 8, ph * rows + 8), (10, 10, 10))
    for i, (v, _) in enumerate(variants):
        sheet.paste(v, ((i % cols) * (pw + 8), (i // cols) * (ph + 8)))

    out = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       '_anim_out', 'line_test.png')
    sheet.save(out)
    print('写出:', out, sheet.size)


if __name__ == '__main__':
    main()
