# character.py —— 128x64 单色屏上的小人
#
# 不用图片，全用线条/椭圆画，所以能做出连续的动画：
#   - 呼吸浮动（上下）
#   - 身体左右摇摆
#   - 手臂摆动，偶尔挥手
#   - 走路时腿交替
#   - 眨眼
#   - 表情跟着 mood 变（眼睛和嘴）

import math


def _ell(fb, cx, cy, rx, ry, c=1):
    for dy in range(-ry, ry + 1):
        k = 1 - (dy * dy) / float(ry * ry)
        if k <= 0:
            continue
        dx = int(rx * math.sqrt(k))
        fb.fill_rect(cx - dx, cy + dy, dx * 2 + 1, 1, c)


def _ring(fb, cx, cy, r, c=1):
    fb.ellipse(cx - r, cy - r, r * 2 + 1, r * 2 + 1, c)


def _curve(fb, cx, cy, half, depth, up=False, c=1):
    for i in range(-half, half + 1):
        t = (i * i) / (half * half) if half else 0
        y = int(cy + (-depth if up else depth) * t)
        lo, hi = (y, cy) if y < cy else (cy, y)
        fb.vline(cx + i, lo, hi - lo + 1, c)


# 情绪 → 眼睛样式
EYES = {
    "happy": "up", "laughing": "up", "funny": "up", "kissy": "up", "delicious": "up",
    "angry": "slant", "silly": "slant",
    "crying": "down", "sad": "down", "embarrassed": "down",
    "surprised": "big", "shocked": "big",
    "thinking": "think", "confused": "think",
    "winking": "wink",
    "cool": "line", "sleepy": "line",
}


def _head_eyes(fb, cx, cy, mood, blink):
    style = EYES.get(mood, "dot")
    if blink:
        fb.hline(cx - 5, cy, 4, 1)
        fb.hline(cx + 2, cy, 4, 1)
        return
    if style == "dot":
        _ell(fb, cx - 3, cy, 1, 2)
        _ell(fb, cx + 3, cy, 1, 2)
    elif style == "up":
        fb.pixel(cx - 4, cy + 1, 1); fb.pixel(cx - 3, cy, 1)
        fb.pixel(cx - 2, cy + 1, 1)
        fb.pixel(cx + 2, cy + 1, 1); fb.pixel(cx + 3, cy, 1)
        fb.pixel(cx + 4, cy + 1, 1)
    elif style == "slant":
        fb.line(cx - 5, cy - 1, cx - 1, cy + 1, 1)
        fb.line(cx + 5, cy - 1, cx + 1, cy + 1, 1)
    elif style == "down":
        fb.line(cx - 5, cy + 1, cx - 1, cy - 1, 1)
        fb.line(cx + 5, cy + 1, cx + 1, cy - 1, 1)
    elif style == "big":
        _ring(fb, cx - 3, cy, 2)
        _ring(fb, cx + 3, cy, 2)
    elif style == "line":
        fb.hline(cx - 5, cy, 4, 1)
        fb.hline(cx + 2, cy, 4, 1)
    elif style == "wink":
        _ell(fb, cx - 3, cy, 1, 2)
        fb.hline(cx + 2, cy, 4, 1)
    elif style == "think":
        _ring(fb, cx - 3, cy, 2)
        _ring(fb, cx + 3, cy, 2)
        fb.pixel(cx - 3, cy - 1, 1)
        fb.pixel(cx + 3, cy - 1, 1)
    else:
        _ell(fb, cx - 3, cy, 1, 2)
        _ell(fb, cx + 3, cy, 1, 2)


def _head_mouth(fb, cx, cy, mood, talk):
    y = cy + 4
    if talk:
        _ell(fb, cx, y, 2, (1 if talk % 2 else 2))
        return
    if mood in ("happy", "laughing", "funny", "loving", "kissy", "delicious", "relaxed"):
        _curve(fb, cx, y - 1, 3, 2)
    elif mood in ("angry", "sad", "crying"):
        _curve(fb, cx, y + 1, 3, 2, up=True)
    elif mood in ("surprised", "shocked"):
        _ring(fb, cx, y, 1)
    else:
        fb.hline(cx - 2, y, 5, 1)


def draw(fb, t, mood="neutral", blink=False, talk=0, feet_y=49, cx=64):
    """画一帧。t 是递增的帧计数，用来算动画相位。"""
    # 相位
    sway = math.sin(t * 0.30)          # 左右摇
    bob = math.sin(t * 0.60)           # 上下浮
    arm = math.sin(t * 0.45)           # 手臂
    leg = math.sin(t * 0.50)           # 腿

    hx = cx + int(3 * sway)
    feet = feet_y + int(1 * bob)
    head_y = feet - 26 + int(1 * bob)

    # ── 头 ──
    _ring(fb, hx, head_y, 7)
    # 头发（顶上两条弧）
    _curve(fb, hx, head_y - 7, 7, -3, up=True)
    fb.pixel(hx - 7, head_y - 2, 1)
    fb.pixel(hx + 7, head_y - 2, 1)

    _head_eyes(fb, hx, head_y, mood, blink)
    _head_mouth(fb, hx, head_y, mood, talk)

    # ── 身体 ──
    neck = head_y + 7
    hip = neck + 10
    fb.vline(hx, neck, 10, 1)

    # ── 手臂（一条摆动，情绪好时挥手）──
    shoulder = neck + 3
    aw = int(5 * arm)
    fb.line(hx, shoulder, hx - 8, shoulder + 6 - aw, 1)
    if mood in ("happy", "laughing", "kissy", "loving", "confident", "funny"):
        # 挥手：手臂抬起来
        fb.line(hx, shoulder, hx + 8, shoulder - 4 + int(2 * arm), 1)
        fb.line(hx + 8, shoulder - 4 + int(2 * arm), hx + 11, shoulder - 8 + int(2 * arm), 1)
    else:
        fb.line(hx, shoulder, hx + 8, shoulder + 6 + aw, 1)

    # ── 腿（交替）──
    lw = int(3 * leg)
    fb.line(hx, hip, hx - 4 + lw, feet, 1)
    fb.line(hx, hip, hx + 4 - lw, feet, 1)

    # ── 脚 ──
    fb.hline(hx - 4 + lw - 2, feet, 4, 1)
    fb.hline(hx + 4 - lw - 1, feet, 4, 1)
