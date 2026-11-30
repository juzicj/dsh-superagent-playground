# 画两条鱼：大鱼是你，小鱼是我
# 参数：--out 输出png  --caption 底部文字  --seed 让每次略有不同
import argparse
import math
import random

from PIL import Image, ImageDraw, ImageFont


def find_font(size):
    """Windows 自带的微软雅黑，找不到就退到默认。"""
    for candidate in (
        r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\simhei.ttf",
    ):
        try:
            return ImageFont.truetype(candidate, size)
        except Exception:
            continue
    return ImageFont.load_default()


def draw_fish(draw, cx, cy, size, body, fin, flip=False, eye_r=None):
    """一条简笔鱼：椭圆身子 + 三角尾巴 + 圆眼睛。"""
    w = size
    h = size * 0.62
    # 尾巴
    tail_dir = 1 if not flip else -1
    tail = [
        (cx - w * 0.46 * tail_dir, cy),
        (cx - w * 0.78 * tail_dir, cy - h * 0.46),
        (cx - w * 0.78 * tail_dir, cy + h * 0.46),
    ]
    # 背鳍
    fin_top = [
        (cx - w * 0.05, cy - h * 0.48),
        (cx + w * 0.12, cy - h * 0.86),
        (cx + w * 0.26, cy - h * 0.42),
    ]
    draw.polygon(tail, fill=fin)
    draw.polygon(fin_top, fill=fin)
    draw.ellipse(
        [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
        fill=body,
        outline=(30, 70, 120),
        width=3,
    )
    # 肚子上的浅色
    draw.ellipse(
        [cx - w * 0.30, cy - h * 0.02, cx + w * 0.30, cy + h * 0.40],
        fill=(255, 255, 255, 90),
    )
    # 眼睛
    er = eye_r or max(4, size * 0.055)
    ex = cx + w * 0.28 * (1 if not flip else 1)
    ey = cy - h * 0.12
    draw.ellipse([ex - er, ey - er, ex + er, ey + er], fill=(255, 255, 255), outline=(30, 70, 120), width=2)
    draw.ellipse(
        [ex - er * 0.45, ey - er * 0.45, ex + er * 0.45, ey + er * 0.45],
        fill=(20, 30, 40),
    )
    # 嘴
    draw.arc(
        [cx + w * 0.38, cy - h * 0.02, cx + w * 0.52, cy + h * 0.14],
        200, 340, fill=(30, 70, 120), width=3,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--caption", default="大鱼是你，小鱼是我")
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()

    rng = random.Random(args.seed)
    W, H = 900, 640
    img = Image.new("RGB", (W, H), (233, 243, 250))
    draw = ImageDraw.Draw(img, "RGBA")

    # 水波背景
    for i in range(9):
        y = 90 + i * 58
        pts = []
        for x in range(0, W + 40, 40):
            pts.append((x, y + math.sin((x / 90.0) + i) * 9))
        draw.line(pts, fill=(190, 215, 235, 150), width=2)

    # 大鱼（爸）
    draw_fish(
        draw, W * 0.36, H * 0.40, 300,
        body=(96, 165, 250), fin=(59, 130, 246), eye_r=18,
    )
    # 小鱼（她）—— 略小、浅一点、朝着大鱼
    draw_fish(
        draw, W * 0.70, H * 0.63, 168,
        body=(147, 197, 253), fin=(96, 165, 250), flip=True, eye_r=11,
    )

    # 几个气泡
    for (bx, by, br) in [
        (W * 0.55, H * 0.30, 9), (W * 0.60, H * 0.24, 6),
        (W * 0.50, H * 0.22, 5), (W * 0.82, H * 0.40, 7),
    ]:
        draw.ellipse(
            [bx - br, by - br, bx + br, by + br],
            outline=(150, 190, 225), width=2,
        )

    # 底部文字
    if args.caption:
        font = find_font(40)
        bbox = draw.textbbox((0, 0), args.caption, font=font)
        tw = bbox[2] - bbox[0]
        draw.text(
            ((W - tw) / 2, H - 96), args.caption,
            font=font, fill=(40, 70, 100),
        )
        # 手写下划线，显得是随手画的
        y = H - 44
        draw.line(
            [(W / 2 - tw / 2 - 10, y), (W / 2 + tw / 2 + 10, y)],
            fill=(150, 190, 225), width=3,
        )

    img.save(args.out)
    print(args.out)


if __name__ == "__main__":
    main()
