# -*- coding: utf-8 -*-
"""不重新画，直接从原图裁头部、横向拉伸到 128x64，只留描边。
横向拉伸看着像作弊，但 Q 版脸本来就是宽的，压扁反而更像。"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

W, H = 128, 64


def stretch_crop(img, box, cutoff, fat=0):
    w, h = img.size
    x0, y0, x1, y1 = [int(v * (w if i % 2 == 0 else h)) for i, v in enumerate(box)]
    part = img.crop((x0, y0, x1, y1)).resize((W, H), Image.LANCZOS)
    g = part.convert('L')
    bw = g.point(lambda v: 0 if v < cutoff else 255, 'L')
    if fat:
        bw = bw.filter(ImageFilter.MinFilter(2 * fat + 1))
    return bw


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

    bust = (0.02, 0.05, 0.98, 0.62)     # 到肩膀
    head = (0.05, 0.06, 0.95, 0.56)     # 只到头

    items = [
        (panel(stretch_crop(img, bust, 90), 'bust <90'), None),
        (panel(stretch_crop(img, bust, 70), 'bust <70'), None),
        (panel(stretch_crop(img, head, 90), 'head <90'), None),
        (panel(stretch_crop(img, head, 70, fat=1), 'head <70 fat'), None),
    ]

    cols = 2
    pw, ph = items[0][0].size
    rows = (len(items) + cols - 1) // cols
    sheet = Image.new('RGB', (pw * cols + 8, ph * rows + 8), (10, 10, 10))
    for i, (v, _) in enumerate(items):
        sheet.paste(v, ((i % cols) * (pw + 8), (i // cols) * (ph + 8)))

    out = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       '_anim_out', 'line_test2.png')
    sheet.save(out)
    print('写出:', out, sheet.size)


if __name__ == '__main__':
    main()
