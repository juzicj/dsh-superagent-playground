# 大肥鱼的画板：几种简笔画，都用真实数据，生成快（<2 秒）
# 用法：
#   python draw.py --type fish  --out a.png --caption "大鱼是你，小鱼是我"
#   python draw.py --type mood  --out b.png --caption "今天有点阴" --data '{"weather":"rain"}'
#   python draw.py --type chart --out c.png --caption "这几天" --data '{"series":[62,64,63,66]}'
#   python draw.py --type stats --out d.png --data '{"rows":[["今天聊了","352 条"],["语音","12 次"]]}'
#   python draw.py --type card  --out e.png --caption "早点睡"
#   python draw.py --type week  --out f.png --data '{"days":[["11-01","卖灯"],["11-02","夜灯"]]}'
import argparse
import json
import math
import random

from PIL import Image, ImageDraw, ImageFont

W, H = 900, 640
BG = (247, 250, 253)
INK = (40, 70, 100)
LIGHT = (150, 190, 225)
BLUE = (96, 165, 250)
BLUE_D = (59, 130, 246)
BLUE_L = (191, 219, 254)
GREY = (148, 163, 184)


def find_font(size, bold=False):
    names = (r"C:\Windows\Fonts\msyhbd.ttc", r"C:\Windows\Fonts\msyh.ttc",
             r"C:\Windows\Fonts\simhei.ttf") if bold else (
        r"C:\Windows\Fonts\msyh.ttc", r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\simhei.ttf")
    for c in names:
        try:
            return ImageFont.truetype(c, size)
        except Exception:
            continue
    return ImageFont.load_default()


def base_canvas():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # 背景水波纹
    for i in range(6):
        y = 60 + i * 100
        pts = [(x, y + math.sin((x + i * 40) / 90) * 8) for x in range(0, W + 1, 20)]
        d.line(pts, fill=(235, 242, 250), width=2)
    return img, d


def hand_text(d, xy, text, size=38, fill=INK, bold=False, underline=False, max_w=None):
    font = find_font(size, bold)
    x, y = xy
    lines = []
    if max_w:
        cur = ""
        for ch in text:
            if d.textlength(cur + ch, font=font) > max_w:
                lines.append(cur)
                cur = ch
            else:
                cur += ch
        if cur:
            lines.append(cur)
    else:
        lines = [text]
    for ln in lines:
        d.text((x, y), ln, font=font, fill=fill)
        if underline:
            tw = d.textlength(ln, font=font)
            d.line([(x - 4, y + size + 6), (x + tw + 4, y + size + 6)], fill=LIGHT, width=3)
        y += size + 14
    return y


def centered(d, text, y, size=40, fill=INK, bold=False, underline=False):
    font = find_font(size, bold)
    tw = d.textlength(text, font=font)
    x = (W - tw) / 2
    d.text((x, y), text, font=font, fill=fill)
    if underline:
        d.line([(x - 10, y + size + 8), (x + tw + 10, y + size + 8)], fill=LIGHT, width=3)


# ---------------------------------------------------------------- 模板
def draw_fish(d, cx, cy, size, body, fin, flip=False, eye_r=None):
    w, h = size, size * 0.62
    tail_dir = -1 if flip else 1
    d.polygon([(cx - w * 0.46 * tail_dir, cy),
               (cx - w * 0.78 * tail_dir, cy - h * 0.46),
               (cx - w * 0.78 * tail_dir, cy + h * 0.46)], fill=fin)
    d.polygon([(cx - w * 0.05, cy - h * 0.48),
               (cx + w * 0.12, cy - h * 0.86),
               (cx + w * 0.26, cy - h * 0.42)], fill=fin)
    d.ellipse([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], fill=body, outline=(30, 70, 120), width=3)
    d.ellipse([cx - w * 0.30, cy - h * 0.02, cx + w * 0.30, cy + h * 0.40], fill=(255, 255, 255))
    er = eye_r or max(4, size * 0.055)
    ex, ey = cx + w * 0.28, cy - h * 0.12
    d.ellipse([ex - er, ey - er, ex + er, ey + er], fill=(255, 255, 255), outline=(30, 70, 120), width=2)
    d.ellipse([ex - er * 0.45, ey - er * 0.45, ex + er * 0.45, ey + er * 0.45], fill=(20, 30, 40))
    d.arc([cx + w * 0.38, cy - h * 0.02, cx + w * 0.52, cy + h * 0.14], 200, 340, fill=(30, 70, 120), width=3)


def tpl_fish(img, d, args):
    draw_fish(d, W * 0.36, H * 0.46, 300, BLUE, BLUE_D, eye_r=18)
    draw_fish(d, W * 0.70, H * 0.63, 168, BLUE_L, BLUE, flip=True, eye_r=11)
    for bx, by, br in [(0.55, 0.30, 9), (0.60, 0.24, 6), (0.50, 0.22, 5), (0.82, 0.40, 7)]:
        d.ellipse([W * bx - br, H * by - br, W * bx + br, H * by + br], outline=LIGHT, width=2)
    if args.caption:
        centered(d, args.caption, H - 110, 40, underline=True)


def tpl_mood(img, d, args):
    """今天的状态：天气符号 + 一句话。"""
    data = json.loads(args.data) if args.data else {}
    weather = data.get("weather", "cloud")
    cx, cy = W / 2, H * 0.40
    if weather == "sun":
        for i in range(12):
            a = i * math.pi / 6
            d.line([(cx + math.cos(a) * 86, cy + math.sin(a) * 86),
                    (cx + math.cos(a) * 120, cy + math.sin(a) * 120)], fill=(251, 191, 36), width=6)
        d.ellipse([cx - 78, cy - 78, cx + 78, cy + 78], fill=(252, 211, 77), outline=(245, 158, 11), width=4)
    elif weather == "rain":
        d.ellipse([cx - 130, cy - 60, cx + 60, cy + 46], fill=GREY, outline=(100, 116, 139), width=3)
        d.ellipse([cx - 40, cy - 96, cx + 130, cy + 40], fill=(203, 213, 225), outline=(100, 116, 139), width=3)
        for i in range(5):
            x = cx - 100 + i * 50
            d.line([(x, cy + 70), (x - 12, cy + 130)], fill=BLUE, width=5)
    elif weather == "night":
        d.ellipse([cx - 70, cy - 70, cx + 70, cy + 70], fill=(226, 232, 240), outline=(148, 163, 184), width=3)
        d.ellipse([cx - 30, cy - 90, cx + 96, cy + 30], fill=BG)
        for i, (sx, sy, sr) in enumerate([(-150, -80, 5), (140, -60, 4), (-110, 90, 4), (160, 80, 3)]):
            d.ellipse([cx + sx - sr, cy + sy - sr, cx + sx + sr, cy + sy + sr], fill=(203, 213, 225))
    else:  # cloud：三个实心圆拼一朵云，颜色要压得住背景
        for (bx, by, br) in [(-95, 0, 78), (10, -34, 92), (96, 6, 68), (-10, 26, 60)]:
            d.ellipse([cx + bx - br, cy + by - br, cx + bx + br, cy + by + br],
                      fill=(203, 213, 225), outline=(100, 116, 139), width=4)
        # 云下面挂几缕风
        for i, off in enumerate([(120, 40), (150, 70), (110, 96)]):
            d.arc([cx - 40 + off[0] * 0.2, cy + off[1] - 18,
                   cx + 120 + off[0] * 0.2, cy + off[1] + 18], 200, 340,
                  fill=(148, 163, 184), width=3)
    if args.caption:
        # 文字居中放底部，别贴左边
        font = find_font(42)
        tw = d.textlength(args.caption, font=font)
        if tw <= W - 140:
            centered(d, args.caption, H - 132, 42, underline=True)
        else:
            hand_text(d, (80, H - 190), args.caption, 38, underline=True, max_w=W - 160)


def tpl_chart(img, d, args):
    """折线图：好感 / 聊天量 / 任意一串数。"""
    data = json.loads(args.data) if args.data else {}
    series = data.get("series") or [50]
    labels = data.get("labels") or [""] * len(series)
    series = [float(x) for x in series]
    if len(series) < 2:
        series = series * 2
    lo, hi = min(series), max(series)
    if hi - lo < 5:
        hi, lo = hi + 3, lo - 3
    x0, x1 = 110, W - 90
    y0, y1 = H - 170, 110
    # 网格
    for i in range(4):
        y = y0 - (y0 - y1) * i / 3
        d.line([(x0, y), (x1, y)], fill=(226, 232, 240), width=2)
        d.text((30, y - 14), f"{lo + (hi - lo) * i / 3:.0f}", font=find_font(22), fill=GREY)
    pts = []
    for i, v in enumerate(series):
        x = x0 + (x1 - x0) * i / max(1, len(series) - 1)
        y = y0 - (y0 - y1) * (v - lo) / (hi - lo)
        pts.append((x, y))
    d.line(pts, fill=BLUE, width=5, joint="curve")
    for (x, y), v in zip(pts, series):
        d.ellipse([x - 9, y - 9, x + 9, y + 9], fill=(255, 255, 255), outline=BLUE_D, width=4)
        d.text((x - 12, y - 40), f"{v:.0f}", font=find_font(24, True), fill=INK)
    for (x, _), lb in zip(pts, labels):
        if lb:
            d.text((x - 26, y0 + 14), str(lb), font=find_font(20), fill=GREY)
    if args.caption:
        hand_text(d, (110, 44), args.caption, 36, underline=True, max_w=W - 220)


def tpl_stats(img, d, args):
    """数据卡片：几行字 + 数字，像便签。"""
    data = json.loads(args.data) if args.data else {}
    rows = data.get("rows") or [["今天", "没数据"]]
    # 卡片
    d.rounded_rectangle([70, 90, W - 70, H - 90], radius=28, fill=(255, 255, 255), outline=LIGHT, width=3)
    if args.caption:
        centered(d, args.caption, 120, 38, bold=True, underline=True)
    y = 220
    for k, v in rows:
        d.text((130, y), str(k), font=find_font(34), fill=INK)
        fv = find_font(40, True)
        tw = d.textlength(str(v), font=fv)
        d.text((W - 130 - tw, y - 4), str(v), font=fv, fill=BLUE_D)
        d.line([(130, y + 56), (W - 130, y + 56)], fill=(241, 245, 249), width=2)
        y += 82
        if y > H - 150:
            break


def tpl_card(img, d, args):
    """便签：一句话，手写感。"""
    d.rounded_rectangle([80, 140, W - 80, H - 140], radius=24, fill=(255, 254, 240), outline=(253, 224, 71), width=4)
    d.line([(80, 140), (80, H - 140)], fill=(250, 204, 21), width=8)
    text = args.caption or "写点什么"
    hand_text(d, (140, 230), text, 46, underline=False, max_w=W - 280)


def tpl_week(img, d, args):
    """一周格子：每天一条，写她记下的事。"""
    data = json.loads(args.data) if args.data else {}
    days = data.get("days") or []
    if not days:
        days = [["—", "空"]]
    n = min(len(days), 5)
    cw = (W - 120) // max(1, n)
    for i in range(n):
        x = 60 + i * cw
        d.rounded_rectangle([x, 150, x + cw - 22, H - 190], radius=18,
                            fill=(255, 255, 255), outline=LIGHT, width=3)
        d.text((x + 18, 170), days[i][0], font=find_font(26, True), fill=BLUE_D)
        hand_text(d, (x + 18, 226), str(days[i][1]), 24, max_w=cw - 58)
    if args.caption:
        centered(d, args.caption, 80, 36, underline=True)


# 追加到 draw.py 的新模板：表情脸 / 爱心进度 / 柱状对比 / 关键词云 / 时间轴
# 由 patch_draw.py 注入
# ---------------------------------------------------------------- 新模板
def _face_frame(d, cx, cy, r):
    """脸的外圈。"""
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 251, 235), outline=INK, width=5)


def tpl_face(img, d, args):
    """简笔表情脸：笑 / 无语 / 困 / 生气 / 委屈。比表情包更像手画的。"""
    said = args.caption or "笑"
    kind = "smile"
    if "无语" in said or "麻" in said:
        kind = "speechless"
    elif "困" in said or "累" in said:
        kind = "tired"
    elif "气" in said or "烦" in said:
        kind = "angry"
    elif "委屈" in said or "哭" in said:
        kind = "sad"

    cx, cy, r = W / 2, H * 0.42, 170
    _face_frame(d, cx, cy, r)

    ex1, ex2 = cx - 62, cx + 62
    ey = cy - 30
    if kind == "smile":
        for ex in (ex1, ex2):
            d.arc([ex - 26, ey - 22, ex + 26, ey + 22], 200, 340, fill=INK, width=6)
        d.arc([cx - 78, cy + 10, cx + 78, cy + 120], 20, 160, fill=INK, width=7)
        # 腮红
        for bx in (cx - 116, cx + 116):
            d.ellipse([bx - 24, cy + 6, bx + 24, cy + 40], fill=(252, 211, 190))
    elif kind == "speechless":
        for ex in (ex1, ex2):
            d.line([(ex - 24, ey), (ex + 24, ey)], fill=INK, width=6)
        d.line([(cx - 40, cy + 70), (cx + 40, cy + 70)], fill=INK, width=7)
        # 一滴汗
        d.polygon([(cx + 130, cy - 70), (cx + 148, cy - 20), (cx + 112, cy - 20)], fill=(147, 197, 253))
    elif kind == "tired":
        for ex in (ex1, ex2):
            d.arc([ex - 26, ey - 20, ex + 26, ey + 20], 20, 160, fill=INK, width=6)
        d.ellipse([cx - 22, cy + 56, cx + 22, cy + 92], outline=INK, width=6)
        for i in range(3):
            zx = cx + 150 + i * 34
            zy = cy - 60 - i * 34
            d.text((zx, zy), "z", font=find_font(30 + i * 8, True), fill=GREY)
    elif kind == "angry":
        for ex in (ex1, ex2):
            d.line([(ex - 26, ey - 14), (ex + 26, ey + 6)], fill=INK, width=6)
        d.arc([cx - 52, cy + 60, cx + 52, cy + 116], 200, 340, fill=INK, width=7)
        # 青筋
        d.line([(cx + 96, cy - 96), (cx + 130, cy - 62)], fill=(248, 113, 113), width=6)
        d.line([(cx + 130, cy - 96), (cx + 96, cy - 62)], fill=(248, 113, 113), width=6)
    else:  # sad
        for ex in (ex1, ex2):
            d.arc([ex - 24, ey - 10, ex + 24, ey + 34], 200, 340, fill=INK, width=6)
        d.arc([cx - 52, cy + 70, cx + 52, cy + 126], 20, 160, fill=INK, width=7)
        # 泪
        d.polygon([(ex1 - 10, ey + 46), (ex1 + 6, ey + 92), (ex1 - 26, ey + 92)], fill=(147, 197, 253))

    if args.caption:
        centered(d, args.caption, H - 120, 40, underline=True)


def tpl_heart(img, d, args):
    """爱心进度：好感度画成一颗填满程度不同的心。"""
    import json as _json
    data = _json.loads(args.data) if args.data else {}
    val = float(data.get("value", 60))
    val = max(0, min(100, val))
    cx, cy, s = W / 2, H * 0.40, 190

    def heart_pts(scale):
        # 一次画完整个轮廓：右半圈往下，左半圈回到起点，避免中线重叠
        pts = []
        for i in range(0, 181):
            t = math.pi * i / 180
            x = 16 * math.sin(t) ** 3
            y = 13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t)
            pts.append((cx + x * scale, cy - y * scale))
        for i in range(180, 0, -1):
            t = math.pi * i / 180
            x = 16 * math.sin(t) ** 3
            y = 13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t)
            pts.append((cx - x * scale, cy - y * scale))
        return pts

    scale = s / 16
    full = heart_pts(scale)
    d.polygon(full, fill=(255, 255, 255), outline=(248, 113, 113), width=5)
    # 填到 val% 高度
    top = cy - 13 * scale
    bottom = cy + 17 * scale
    fill_y = bottom - (bottom - top) * val / 100
    layer = Image.new("RGB", (W, H), BG)
    ld = ImageDraw.Draw(layer)
    ld.polygon(full, fill=(244, 114, 182))
    mask = Image.new("L", (W, H), 0)
    md = ImageDraw.Draw(mask)
    md.rectangle([0, fill_y, W, H], fill=255)
    img.paste(layer, (0, 0), mask)
    d = ImageDraw.Draw(img)
    d.polygon(full, outline=(248, 113, 113), width=5)
    centered(d, f"{val:.0f}", H * 0.38, 64, (255, 255, 255), bold=True)
    if args.caption:
        centered(d, args.caption, H - 130, 38, underline=True)


def tpl_bar(img, d, args):
    """柱状对比：几天聊天量 / 几个人的好感。"""
    import json as _json
    data = _json.loads(args.data) if args.data else {}
    items = data.get("items") or [["A", 10], ["B", 20], ["C", 15]]
    items = [(str(k), float(v)) for k, v in items][:8]
    hi = max(v for _, v in items) or 1
    n = len(items)
    x0, x1 = 110, W - 110
    y0 = H - 150
    bw = (x1 - x0) / max(1, n) * 0.58
    gap = (x1 - x0) / max(1, n)
    for i, (k, v) in enumerate(items):
        h = (y0 - 140) * v / hi
        cx = x0 + gap * i + gap / 2
        d.rounded_rectangle([cx - bw / 2, y0 - h, cx + bw / 2, y0], radius=10,
                            fill=BLUE, outline=BLUE_D, width=3)
        fv = find_font(26, True)
        tw = d.textlength(f"{v:.0f}", font=fv)
        d.text((cx - tw / 2, y0 - h - 40), f"{v:.0f}", font=fv, fill=INK)
        fk = find_font(22)
        tw2 = d.textlength(k, font=fk)
        d.text((cx - tw2 / 2, y0 + 14), k, font=fk, fill=GREY)
    d.line([(x0, y0), (x1, y0)], fill=LIGHT, width=3)
    if args.caption:
        hand_text(d, (110, 50), args.caption, 36, underline=True, max_w=W - 240)


def tpl_tag(img, d, args):
    """关键词云：从今天的话里挑几个高频词，大小错落。"""
    import json as _json
    import random as _random
    data = _json.loads(args.data) if args.data else {}
    tags = data.get("tags") or ["聊天", "晚安", "夜灯"]
    if not tags:
        tags = ["今天", "没什么"]
    cx, cy = W / 2, H * 0.46
    placed = []
    _random.seed(7)
    for i, t in enumerate(tags[:12]):
        size = int(54 - i * 2.6)
        if size < 22:
            size = 22
        f = find_font(size, i < 3)
        tw = d.textlength(t, font=f)
        for _ in range(80):
            x = cx + _random.uniform(-1, 1) * (W * 0.36)
            y = cy + _random.uniform(-1, 1) * (H * 0.28)
            box = (x - tw / 2 - 6, y - size / 2 - 6, x + tw / 2 + 6, y + size / 2 + 6)
            if all(box[2] < b[0] or box[0] > b[2] or box[3] < b[1] or box[1] > b[3] for b in placed):
                placed.append(box)
                color = BLUE_D if i < 3 else (GREY if i % 2 else INK)
                d.text((x - tw / 2, y - size / 2), t, font=f, fill=color)
                break
    if args.caption:
        centered(d, args.caption, 70, 34, underline=True)


def tpl_timeline(img, d, args):
    """今天的时间轴：几点发生了什么。"""
    import json as _json
    data = _json.loads(args.data) if args.data else {}
    events = data.get("events") or [["09:00", "起床"], ["12:00", "吃饭"]]
    events = events[:7]
    x = 210
    y = 170
    step = (H - 300) / max(1, len(events))
    d.line([(x, 140), (x, H - 150)], fill=LIGHT, width=4)
    for i, (t, what) in enumerate(events):
        yy = y + step * i
        d.ellipse([x - 12, yy - 12, x + 12, yy + 12], fill=BLUE_D, outline=(30, 70, 120), width=2)
        d.text((x - 190, yy - 16), str(t), font=find_font(26, True), fill=BLUE_D)
        hand_text(d, (x + 40, yy - 22), str(what), 28, max_w=W - x - 100)
    if args.caption:
        hand_text(d, (90, 50), args.caption, 34, underline=True, max_w=W - 240)


EXTRA_TEMPLATES = {
    "face": tpl_face, "heart": tpl_heart, "bar": tpl_bar,
    "tag": tpl_tag, "timeline": tpl_timeline,
}


TEMPLATES = {
    "fish": tpl_fish, "mood": tpl_mood, "chart": tpl_chart,
    "stats": tpl_stats, "card": tpl_card, "week": tpl_week,
}
TEMPLATES.update(EXTRA_TEMPLATES)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--type", default="fish", choices=list(TEMPLATES))
    p.add_argument("--out", required=True)
    p.add_argument("--caption", default="")
    p.add_argument("--data", default="")
    p.add_argument("--data-file", default="")
    p.add_argument("--seed", default="0")
    args = p.parse_args()
    # 命令行里直接传 JSON 会被 shell 吃掉引号，优先从文件读
    if args.data_file:
        try:
            with open(args.data_file, "r", encoding="utf-8-sig") as fp:
                args.data = fp.read().strip()
        except Exception as e:
            print("读数据文件失败:", e)
    random.seed(int(args.seed) if str(args.seed).isdigit() else 0)

    img, d = base_canvas()
    TEMPLATES[args.type](img, d, args)
    img.save(args.out)
    print(args.out)


if __name__ == "__main__":
    main()
