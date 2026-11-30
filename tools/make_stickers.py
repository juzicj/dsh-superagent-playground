# 生成大肥鱼的表情包
#   python make_stickers.py --out "...\workspace\表情"
#
# 两种：
#   1. 用她自己的头像（tools\avatar.jpg）做的，和她的形象一致
#   2. 纯字卡，给损人的时候用
# 想加新表情：往 AVATAR_STICKERS / TEXT_STICKERS 里加一条，重跑（同名覆盖）
import argparse
import os
import random

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_AVATAR = os.path.join(HERE, 'avatar.jpg')

FONT_FILES = (
    r'C:\Windows\Fonts\msyhbd.ttc',
    r'C:\Windows\Fonts\msyh.ttc',
    r'C:\Windows\Fonts\simhei.ttf',
)

# 名字, 大字, 版式
AVATAR_STICKERS = [
    ('在吗', '在吗', 'bubble'),
    ('乐', '乐', 'bigtop'),
    ('吃了吗', '吃了吗', 'band'),
    ('嘻嘻', '嘻嘻', 'closeup'),
    ('饿了', '饿了', 'bigbottom'),
    ('摸鱼中', '摸鱼中', 'tilt'),
]

# 名字, 大字, 背景色, 字的颜色
TEXT_STICKERS = [
    ('无语', '无语', (226, 232, 240), (51, 65, 85)),
    ('麻了', '麻了', (237, 233, 254), (67, 56, 202)),
    ('告辞', '告辞', (220, 252, 231), (22, 101, 52)),
    ('服了', '服了', (255, 228, 230), (159, 18, 57)),
    ('累了', '累了', (224, 242, 254), (12, 74, 110)),
    ('笑死', '笑死', (255, 237, 213), (154, 52, 18)),
]


def font(size):
    for path in FONT_FILES:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def text_at(draw, text, xy, size, fill=(20, 20, 20), stroke=(255, 255, 255), width=9, anchor='mm'):
    draw.text(xy, text, font=font(size), fill=fill, anchor=anchor, stroke_width=width, stroke_fill=stroke)


def rounded(img, radius=34):
    mask = Image.new('L', img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.size[0] - 1, img.size[1] - 1], radius=radius, fill=255)
    out = Image.new('RGBA', img.size, (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out


def make_avatar_sticker(avatar, style, big, path):
    side = 520
    img = avatar.resize((side, side))

    if style == 'bigtop':
        canvas = img.copy()
        text_at(ImageDraw.Draw(canvas), big, (side // 2, 74), 100)
    elif style == 'bigbottom':
        canvas = img.copy()
        text_at(ImageDraw.Draw(canvas), big, (side // 2, side - 62), 96)
    elif style == 'band':
        canvas = Image.new('RGB', (side + 26, side + 120), (255, 255, 255))
        canvas.paste(rounded(img, 36), (13, 13), rounded(img, 36))
        text_at(ImageDraw.Draw(canvas), big, (canvas.width // 2, side + 66), 62, stroke=(255, 255, 255), width=0)
    elif style == 'bubble':
        canvas = Image.new('RGB', (560, 760), (232, 240, 250))
        crop = avatar.crop((40, 60, 600, 620)).resize((520, 520))
        canvas.paste(rounded(crop, 30), (20, 190), rounded(crop, 30))
        draw = ImageDraw.Draw(canvas)
        draw.rounded_rectangle([56, 26, 504, 148], radius=28, fill=(255, 255, 255), outline=(150, 180, 210), width=3)
        draw.polygon([(236, 148), (292, 148), (248, 200)], fill=(255, 255, 255))
        text_at(draw, big, (280, 88), 60, stroke=(255, 255, 255), width=0)
    elif style == 'closeup':
        crop = avatar.crop((70, 60, 590, 580)).resize((520, 520))
        canvas = crop.copy()
        text_at(ImageDraw.Draw(canvas), big, (canvas.width - 110, canvas.height - 96), 84)
    elif style == 'tilt':
        canvas = img.rotate(-4, resample=Image.BICUBIC, expand=True, fillcolor=(255, 255, 255))
        draw = ImageDraw.Draw(canvas)
        text_at(draw, big, (canvas.width // 2, canvas.height // 2 + 10), 96, fill=(255, 255, 255),
                stroke=(30, 70, 120), width=10)
    else:
        raise ValueError(style)
    canvas.save(path, 'PNG')


def make_text_card(big, bg, ink, path):
    size = 400
    img = Image.new('RGB', (size, size), bg)
    draw = ImageDraw.Draw(img)
    rng = random.Random(big)
    for _ in range(700):
        draw.point((rng.randrange(size), rng.randrange(size)),
                   fill=tuple(min(255, c + 8) for c in bg))
    f = font(128)
    bbox = draw.textbbox((0, 0), big, font=f)
    draw.text(((size - (bbox[2] - bbox[0])) / 2 - bbox[0], (size - (bbox[3] - bbox[1])) / 2 - bbox[1] - 12),
              big, font=f, fill=ink)
    draw.line([(size * 0.3, size * 0.72), (size * 0.7, size * 0.72)], fill=ink, width=6)
    img.save(path, 'PNG')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', required=True)
    parser.add_argument('--avatar', default=DEFAULT_AVATAR)
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)

    if os.path.exists(args.avatar):
        avatar = Image.open(args.avatar).convert('RGB')
        for name, big, style in AVATAR_STICKERS:
            target = os.path.join(args.out, f'{name}.png')
            make_avatar_sticker(avatar, style, big, target)
            print(target)
    else:
        print('没有头像原图，跳过头像表情：', args.avatar)

    for name, big, bg, ink in TEXT_STICKERS:
        target = os.path.join(args.out, f'{name}.png')
        make_text_card(big, bg, ink, target)
        print(target)


if __name__ == '__main__':
    main()
