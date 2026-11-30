# face.py —— 128x64 单色屏上的「大肥鱼」界面
#
# 布局照抄彩屏那套结构（顶栏 / 中间角色 / 底部标签），只是单色：
#
#   ┌──────────────────────────┐
#   │ READY              23:31 │  ← 顶栏
#   ├──────────────────────────┤
#   │                          │
#   │        ●       ●         │  ← 角色区（眼睛+嘴+装饰）
#   │         ╰─────╯          │
#   │                          │
#   ├──────────────────────────┤
#   │ [FACE]  INFO   ANIM      │  ← 底部标签
#   └──────────────────────────┘

import math

import character
import pixel
import clockface
import bigclock
import doll

W, H = 128, 64
TOP_H = 11          # 顶栏高度
BOT_Y = 52          # 底栏分隔线
EYE_Y = 26
LX, RX = 42, 86

PAGES = ("DOLL", "FACE", "INFO", "SYS", "SRV", "ENV", "CLOCK")

MOOD_STYLE = {
    "neutral":     ("dot",   "flat"),
    "happy":       ("dot",   "smile"),
    "laughing":    ("up",    "big"),
    "funny":       ("up",    "big"),
    "silly":       ("slant", "smile"),
    "confident":   ("dot",   "smirk"),
    "cool":        ("line",  "smirk"),
    "winking":     ("wink",  "smile"),
    "kissy":       ("up",    "small"),
    "loving":      ("dot",   "smile"),
    "delicious":   ("up",    "small"),
    "relaxed":     ("line",  "smile"),
    "thinking":    ("think", "flat"),
    "confused":    ("think", "wavy"),
    "surprised":   ("big",   "o"),
    "shocked":     ("big",   "open"),
    "angry":       ("slant", "frown"),
    "sad":         ("down",  "frown"),
    "crying":      ("down",  "frown"),
    "embarrassed": ("down",  "flat"),
    "sleepy":      ("line",  "small"),
}


# ── 基础图形 ──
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


_HEART = (".#.#.", "#####", ".###.", "..#..")


def _heart(fb, x, y, c=1):
    for r, row in enumerate(_HEART):
        for i, ch in enumerate(row):
            if ch == '#':
                fb.pixel(x + i, y + r, c)


# ── 眼睛 ──
def _eyes(fb, style, blink, y, dx=0):
    lx = LX + dx
    rx = RX + dx
    if blink:
        fb.hline(lx - 10, y, 20, 1)
        fb.hline(rx - 10, y, 20, 1)
        return
    if style == "dot":
        _ell(fb, lx, y, 7, 8)
        _ell(fb, rx, y, 7, 8)
    elif style == "big":
        _ring(fb, lx, y, 10)
        _ring(fb, rx, y, 10)
        _ell(fb, lx, y, 4, 4)
        _ell(fb, rx, y, 4, 4)
    elif style == "line":
        fb.hline(lx - 11, y, 22, 1)
        fb.hline(rx - 11, y, 22, 1)
    elif style == "up":
        _curve(fb, lx, y + 6, 11, -9, up=True)
        _curve(fb, rx, y + 6, 11, -9, up=True)
    elif style == "down":
        fb.line(lx - 11, y - 7, lx + 9, y + 6, 1)
        fb.line(rx + 11, y - 7, rx - 9, y + 6, 1)
    elif style == "slant":
        fb.line(lx + 10, y - 9, lx - 8, y, 1)
        fb.line(lx - 8, y, lx + 10, y + 9, 1)
        fb.line(rx - 10, y - 9, rx + 8, y, 1)
        fb.line(rx + 8, y, rx - 10, y + 9, 1)
    elif style == "wink":
        _ell(fb, lx, y, 7, 8)
        fb.hline(rx - 11, y, 22, 1)
    elif style == "think":
        _ring(fb, lx, y, 9)
        _ring(fb, rx, y, 9)
        _ell(fb, lx + 3, y - 4, 3, 3)
        _ell(fb, rx + 3, y - 4, 3, 3)
    else:
        _ell(fb, lx, y, 7, 8)
        _ell(fb, rx, y, 7, 8)


# ── 嘴巴 ──
def _mouth(fb, style, talk, y):
    if talk:
        style = "open" if talk % 2 else "small"
    if style == "smile":
        _curve(fb, 64, y, 20, 6)
    elif style == "frown":
        _curve(fb, 64, y + 6, 18, 6, up=True)
    elif style == "flat":
        fb.hline(50, y, 29, 1)
    elif style == "smirk":
        _curve(fb, 58, y, 15, 4)
        fb.hline(78, y - 3, 9, 1)
    elif style == "big":
        _ell(fb, 64, y, 16, 8)
        fb.fill_rect(64 - 14, y - 8, 29, 4, 0)
    elif style == "open":
        _ell(fb, 64, y, 9, 7)
        fb.fill_rect(64 - 7, y - 7, 15, 3, 0)
    elif style == "small":
        _ell(fb, 64, y, 6, 4)
    elif style == "o":
        _ring(fb, 64, y, 7)
    elif style == "wavy":
        for x in range(48, 81, 8):
            fb.line(x, y, x + 4, y - 3, 1)
            fb.line(x + 4, y - 3, x + 8, y, 1)
    else:
        fb.hline(50, y, 29, 1)


# ── 装饰 ──
def _accent(fb, mood, y):
    if mood == "crying":
        fb.vline(LX - 13, y + 9, 6, 1)
        fb.vline(RX + 13, y + 9, 6, 1)
        fb.vline(LX - 13, y + 17, 3, 1)
        fb.vline(RX + 13, y + 17, 3, 1)
    elif mood == "angry":
        fb.hline(102, 14, 9, 1)
        fb.hline(102, 19, 9, 1)
        fb.vline(104, 11, 11, 1)
        fb.vline(109, 11, 11, 1)
    elif mood == "embarrassed":
        for i in range(3):
            fb.line(17 + i * 3, 44, 21 + i * 3, 39, 1)
            fb.line(102 + i * 3, 44, 106 + i * 3, 39, 1)
    elif mood == "sleepy":
        fb.text("z", 104, 16, 1)
        fb.text("Z", 111, 13, 1)
    elif mood == "confused":
        fb.text("?", 108, 14, 1)
    elif mood in ("surprised", "shocked"):
        fb.text("!", 108, 14, 1)
    elif mood == "loving":
        _heart(fb, 104, 16)
        _heart(fb, 114, 13)
    elif mood == "kissy":
        _heart(fb, 106, 15)
    elif mood == "thinking":
        fb.pixel(102, 20, 1)
        fb.pixel(109, 17, 1)
        fb.pixel(116, 14, 1)
    elif mood in ("laughing", "funny"):
        fb.vline(LX - 13, y + 9, 5, 1)
        fb.vline(RX + 13, y + 9, 5, 1)
    elif mood == "cool":
        fb.fill_rect(96, 14, 12, 6, 1)
        fb.fill_rect(110, 14, 12, 6, 1)
        fb.hline(108, 16, 2, 1)


# ── 界面框架 ──
def _chrome(fb, page, left, right, subtitle=None, frame=0):
    """顶栏和底栏。subtitle 有内容时，底栏改成滚动字幕（她正在说的话）。"""
    fb.text(left[:9], 2, 2, 1)
    w = len(right) * 8
    fb.text(right[:15], 126 - w if w < 126 else 0, 2, 1)
    fb.hline(0, TOP_H, 128, 1)

    fb.hline(0, BOT_Y, 128, 1)
    if subtitle:
        # 她在说话：底栏跳一排声波。
        # （2026-11-23：本来想滚她的原话，但这块屏没有中文字库，
        #   中文写进 fb.text() 只有乱码，只能改用波形表示"正在说"。）
        for i in range(13):
            h = 2 + (frame + i * 3) % 6
            fb.vline(6 + i * 6, BOT_Y + 11 - h, h, 1)
        fb.text("TALK", 92, BOT_Y + 3, 1)
        return
    name = PAGES[page] if 0 <= page < len(PAGES) else "?"
    fb.text(name, 3, BOT_Y + 3, 1)
    # 右侧圆点：当前页实心（6 页时 124 起步，最后一颗不会顶出屏幕）
    n = len(PAGES)
    dx = 124 - (n - 1) * 7
    for i in range(n):
        cx = dx + i * 7
        cy = BOT_Y + 6
        if i == page:
            fb.fill_rect(cx - 1, cy - 1, 4, 4, 1)
        else:
            fb.pixel(cx, cy, 1)


def render(scr, mood, page=0, blink=False, talk=0, frame=0,
           status="READY", clock="", info=None, timer=None, action=None,
           subtitle=None, big=None):
    """画一帧整体界面。subtitle = 她正在说的那句话（底栏滚动字幕）。
    big = 时钟页中间那个大数字（顶栏的 clock 这时候用来放日期）。"""
    if not scr.ok or scr.dev is None:
        return
    d = scr.dev
    fb = d.fb
    d.fill(0)

    # 立绘页（DOLL）：整屏只有她，顶栏底栏全不要（2026-11-27 他定的）。
    # 前七版（原图直转、抖动、手绘四版、照片提线）全丑，第八版用拼豆图纸
    # 的像素画取最暗一档当描边才认得出——那不是照片，是有人专门为低分辨率
    # 做过取舍的图像。
    if page == 0:
        # 轻轻上下浮，别让她像张图片钉在那儿。
        # frame 每 250ms 加一，所以每个相位 500ms、一个来回 2 秒。
        # 幅度给 2 像素——1 像素在 64 高的屏上几乎看不出来。
        bob = (0, 1, 2, 1)[(frame // 2) % 4]
        oy = 31 + bob - doll.H // 2
        ox = 64 - doll.W // 2
        doll.draw(fb, 64, 31 + bob)
        # 眨眼：每 3.5 秒闭一次，闭一帧（250ms）。就是眼睛那一带画两条横线。
        # 坐标是拿 8 像素网格叠在 52x52 点阵上量出来的。
        if frame % 14 == 0:
            fb.hline(ox + 15, oy + 32, 9, 1)
            fb.hline(ox + 29, oy + 32, 9, 1)
        d.show()
        return

    _chrome(fb, page, status, clock, subtitle=subtitle, frame=frame)

    if page == 1:
        # 大脸页：脸往上收 4 像素，底下留一行给温湿度 / 人体感应
        bob = (frame // 3) % 2
        y = EYE_Y + bob
        eyes, mouth = MOOD_STYLE.get(mood, ("dot", "flat"))
        dx = 0
        if action == "look_left":
            dx = -5
        elif action == "look_right":
            dx = 5
        elif action == "yawn":
            eyes = "line"
            mouth = "open"
            blink = True
        elif action == "stretch":
            eyes = "line"
            mouth = "small"
            blink = True
        elif action == "scratch":
            mouth = "flat"
        elif action == "nod":
            y += 2
        _accent(fb, mood, y)
        _eyes(fb, eyes, blink, y, dx)
        _mouth(fb, mouth, talk, 41 + bob)
        # 底栏里那个小方框：检测到人时填实（2026-11-22）
        if info:
            near = (str(info[0]) == "1")
            fb.rect(46, BOT_Y + 3, 9, 7, 1)
            if near:
                fb.fill_rect(48, BOT_Y + 5, 5, 3, 1)
            fb.text("PIR", 59, BOT_Y + 3, 1)
    elif page == 6:
        # 时钟页（2026-11-23：给"透明屏桌面版"做的界面草稿，
        # 那块 1.51 寸屏也是 128x64 单色，做好直接迁过去）
        # 换成七段式大数字：原来那个 5x7 点阵放大 3 倍只有 21px 高，
        # 128 宽的屏上数字小得像个注脚。日期被挪到顶栏，这里只留大钟。
        s = big or clock
        if s:
            bigclock.draw_center(fb, s, 15, 21, 33, 4)
    else:
        # 信息页（INFO / SYS 共用）
        lines = info or []
        yy = TOP_H + 3
        for s2 in lines[:4]:
            fb.text(str(s2)[:16], 2, yy, 1)
            yy += 10
    d.show()
