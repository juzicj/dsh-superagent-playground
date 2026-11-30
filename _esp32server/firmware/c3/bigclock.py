# bigclock.py —— 七段式大数字（给 CLOCK 页用）
#
# 为什么不用字模：128x64 的屏上，原来那套 5x7 点阵放大三倍也只有 21 像素高，
# 数字小得像个注脚。七段式用几个 fill_rect 就能画出任意大小的数字，
# 不用维护字模表，改尺寸只改一个参数。
#
# 顺带的好处：全部是细线条，没有大面积实心块——将来搬到 1.51 寸透明屏上
# 正好，透明屏亮的才是可见的，实心块会糊成一片白。

# 七段命名（和数码管一样）：
#    --a--
#   |     |
#   f     b
#   |     |
#    --g--
#   |     |
#   e     c
#   |     |
#    --d--
SEGMENTS = {
    "0": "abcdef",
    "1": "bc",
    "2": "abged",
    "3": "abgcd",
    "4": "fgbc",
    "5": "afgcd",
    "6": "afgedc",
    "7": "abc",
    "8": "abcdefg",
    "9": "abcdfg",
    "-": "g",
    " ": "",
}


def _digit(fb, ch, x, y, w, h, t, c=1):
    segs = SEGMENTS.get(ch, "")
    half = h // 2
    mid = y + half - t // 2
    vt = mid - (y + t)              # 上半截竖笔的长度（顶到中间的横笔）
    vb = (y + h - t) - (mid + t)    # 下半截

    if "a" in segs:
        fb.fill_rect(x + t, y, w - 2 * t, t, c)
    if "d" in segs:
        fb.fill_rect(x + t, y + h - t, w - 2 * t, t, c)
    if "g" in segs:
        fb.fill_rect(x + t, mid, w - 2 * t, t, c)
    if "f" in segs:
        fb.fill_rect(x, y + t, t, vt, c)
    if "b" in segs:
        fb.fill_rect(x + w - t, y + t, t, vt, c)
    if "e" in segs:
        fb.fill_rect(x, mid + t, t, vb, c)
    if "c" in segs:
        fb.fill_rect(x + w - t, mid + t, t, vb, c)


def _colon(fb, x, y, h, t, c=1):
    fb.fill_rect(x, y + h // 3, t, t, c)
    fb.fill_rect(x, y + 2 * h // 3 - t, t, t, c)


def width(s, w, t, gap=None):
    """算出这串字符要占多宽（字符之间留一个 t 的缝）"""
    gap = t if gap is None else gap
    n = 0
    total = 0
    for ch in s:
        if ch == ":":
            total += 2 * t
        else:
            total += w
        n += 1
    return total + gap * (n - 1 if n > 1 else 0)


def draw(fb, s, x, y, w, h, t, c=1, gap=None):
    """在 (x, y) 起画一串 "12:34"。w/h 是一个数字的宽高，t 是笔画粗细。"""
    gap = t if gap is None else gap
    cx = x
    for ch in s:
        if ch == ":":
            _colon(fb, cx, y, h, t, c)
            cx += 2 * t + gap
        else:
            _digit(fb, ch, cx, y, w, h, t, c)
            cx += w + gap


def draw_center(fb, s, y, w, h, t, screen_w=128, c=1, gap=None):
    """水平居中"""
    total = width(s, w, t, gap)
    x = (screen_w - total) // 2
    draw(fb, s, x, y, w, h, t, c, gap)
    return total
