# -*- coding: utf-8 -*-
"""大肥鱼像素立绘 · 绘制脚本（迭代用，最终会烘成 doll.py 的 ASCII 点阵）"""
import os
import struct
import zlib

W, H = 128, 64


class Canvas:
    def __init__(self, w=W, h=H):
        self.w, self.h = w, h
        self.px = bytearray(w * h)

    def plot(self, x, y, v=1):
        x, y = int(x), int(y)
        if 0 <= x < self.w and 0 <= y < self.h:
            self.px[y * self.w + x] = v

    def fill(self, v=0):
        for i in range(len(self.px)):
            self.px[i] = v

    def hline(self, x0, x1, y, v=1):
        if x1 < x0:
            x0, x1 = x1, x0
        for x in range(int(x0), int(x1) + 1):
            self.plot(x, y, v)

    def vline(self, x, y0, y1, v=1):
        if y1 < y0:
            y0, y1 = y1, y0
        for y in range(int(y0), int(y1) + 1):
            self.plot(x, y, v)

    def rect(self, x0, y0, x1, y1, v=1):
        self.hline(x0, x1, y0, v)
        self.hline(x0, x1, y1, v)
        self.vline(x0, y0, y1, v)
        self.vline(x1, y0, y1, v)

    def fill_rect(self, x0, y0, x1, y1, v=1):
        for y in range(int(y0), int(y1) + 1):
            self.hline(x0, x1, y, v)

    def ellipse(self, cx, cy, rx, ry, v=1, filled=True, thick=1):
        """整数椭圆；filled=False 时画环，thick 控制线宽"""
        for y in range(int(cy - ry) - 1, int(cy + ry) + 2):
            for x in range(int(cx - rx) - 1, int(cx + rx) + 2):
                dx = (x - cx) / float(rx)
                dy = (y - cy) / float(ry)
                d = dx * dx + dy * dy
                if filled:
                    if d <= 1.0:
                        self.plot(x, y, v)
                else:
                    inner = max(0.0, 1.0 - thick * (2.0 / min(rx, ry)))
                    if inner < d <= 1.0:
                        self.plot(x, y, v)

    def arc(self, cx, cy, rx, ry, y0, y1, v=1, thick=1):
        """只画椭圆的上半部分（y 在 [y0,y1] 之间）"""
        for y in range(int(y0), int(y1) + 1):
            for x in range(int(cx - rx) - 1, int(cx + rx) + 2):
                dx = (x - cx) / float(rx)
                dy = (y - cy) / float(ry)
                d = dx * dx + dy * dy
                inner = max(0.0, 1.0 - thick * (2.0 / min(rx, ry)))
                if inner < d <= 1.0:
                    self.plot(x, y, v)

    def line(self, x0, y0, x1, y1, v=1):
        x0, y0, x1, y1 = int(x0), int(y0), int(x1), int(y1)
        dx, dy = abs(x1 - x0), abs(y1 - y0)
        sx = 1 if x0 < x1 else -1
        sy = 1 if y0 < y1 else -1
        err = dx - dy
        while True:
            self.plot(x0, y0, v)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 > -dy:
                err -= dy
                x0 += sx
            if e2 < dx:
                err += dx
                y0 += sy

    def mirror(self, cx):
        """左右镜像：把左半边抄到右半边（cx 是镜像轴）"""
        for y in range(self.h):
            for x in range(cx):
                self.px[y * self.w + (2 * cx - x)] = self.px[y * self.w + x]


def draw(c):
    """学 pixel.py 那种"简单才可爱"的路子：线少、形状整、只加她的识别特征。
    加的四样：呆毛、蕾丝发带、长发、鲸鱼尾巴。"""
    c.fill(0)

    # ── 呆毛 ──
    c.line(64, 9, 64, 4)
    c.line(64, 4, 60, 3)
    c.line(60, 3, 57, 5)

    # ── 脸：一个干净的圆 ──
    c.ellipse(64, 24, 15, 14, 1, filled=False, thick=2)

    # ── 蕾丝发带：贴着额头的一圈小半圆（不是浮在头顶）──
    for x in range(52, 78, 4):
        c.arc(x, 12, 2, 2, 9, 12, 1, thick=1)

    # ── 长发：两侧各一束"收尖"的发绺（画封闭轮廓，不是一根线）──
    # 左
    c.line(50, 18, 45, 43)
    c.line(45, 43, 48, 48)
    c.line(48, 48, 52, 38)
    c.line(52, 38, 51, 20)
    # 右
    c.line(78, 18, 83, 43)
    c.line(83, 43, 80, 48)
    c.line(80, 48, 76, 38)
    c.line(76, 38, 77, 20)

    # ── 眼睛：两只竖椭圆的豆豆眼 ──
    c.ellipse(57, 25, 3, 4, 1, filled=True)
    c.ellipse(71, 25, 3, 4, 1, filled=True)

    # ── 嘴：一个小小的笑 ──
    c.plot(63, 33, 1)
    c.plot(64, 34, 1)
    c.plot(65, 33, 1)

    # ── 耳鳍 ──
    c.line(49, 29, 44, 31)
    c.line(44, 31, 49, 33)
    c.line(79, 29, 84, 31)
    c.line(84, 31, 79, 33)

    # ── 脖子 ──
    c.line(62, 38, 62, 40)
    c.line(66, 38, 66, 40)

    # ── 裙子 ──
    c.line(56, 40, 62, 40)
    c.line(66, 40, 72, 40)
    c.line(56, 40, 50, 54)
    c.line(72, 40, 78, 54)
    c.hline(50, 78, 54, 1)
    for x in range(52, 78, 4):
        c.plot(x, 55, 1)
    c.hline(50, 78, 55, 1)

    # ── 领结（她身上最认得出的一处）──
    c.fill_rect(61, 41, 63, 42, 1)
    c.line(61, 41, 58, 39)
    c.line(61, 42, 58, 44)
    c.line(63, 41, 66, 39)
    c.line(63, 42, 66, 44)

    # ── 围裙 + 上面那条鲸鱼 ──
    c.rect(59, 45, 69, 53, 1)
    c.ellipse(64, 50, 3, 2, 1, filled=True)
    c.plot(61, 49, 1)
    c.plot(60, 48, 1)
    c.plot(64, 47, 1)

    # ── 手臂 ──
    c.line(56, 42, 53, 47)
    c.line(72, 42, 75, 47)

    # ── 鲸鱼尾巴：从裙摆右侧伸出去，两片叶瓣 ──
    c.line(78, 48, 86, 47)
    c.line(86, 47, 92, 42)
    c.line(92, 42, 94, 46)
    c.line(94, 46, 89, 49)
    c.line(86, 47, 90, 53)
    c.line(90, 53, 94, 50)
    c.line(78, 49, 85, 51)

    # ── 脚 ──
    c.line(58, 57, 60, 57)
    c.line(68, 57, 70, 57)
    c.plot(59, 58, 1)
    c.plot(69, 58, 1)


def write_png(path, c, scale=3):
    w, h = c.w * scale, c.h * scale
    gray = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            gray[y * w + x] = 255 if c.px[(y // scale) * c.w + (x // scale)] else 0
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += gray[y * w:(y + 1) * w]

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data
                + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 0, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 6))
    png += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(png)


def emit_py(c, path):
    """把画好的点阵烘成 firmware/c3/doll.py（只保留有内容的包围盒）"""
    xs, ys = [], []
    for y in range(c.h):
        for x in range(c.w):
            if c.px[y * c.w + x]:
                xs.append(x)
                ys.append(y)
    x0, x1 = min(xs) - 1, max(xs) + 1
    y0, y1 = min(ys) - 1, max(ys) + 1
    w, h = x1 - x0 + 1, y1 - y0 + 1

    rows = []
    for y in range(y0, y1 + 1):
        rows.append(''.join('#' if c.px[y * c.w + x] else '.' for x in range(x0, x1 + 1)))

    pts = [(x - x0, y - y0) for y in range(y0, y1 + 1) for x in range(x0, x1 + 1)
           if c.px[y * c.w + x]]

    with open(path, 'w', encoding='utf-8') as f:
        f.write('# doll.py —— 大肥鱼的像素立绘（%dx%d）\n' % (w, h))
        f.write('# 由 tools/_dollbuild.py 生成，原件是几何图元画的，改完重新生成即可。\n')
        f.write('# 特征：呆毛 / 蕾丝发带 / 长发 / 豆豆眼 / 领结 / 围裙上的小鲸鱼 / 鲸鱼尾巴\n')
        f.write('# 单色屏画质上限就到这，想立绘得换彩色屏。\n\n')
        f.write('W, H = %d, %d\n\n' % (w, h))
        f.write('# 预览（# = 亮，. = 灭），改这里就能直接改造型\n')
        f.write('ROWS = [\n')
        for r in rows:
            f.write('    "%s",\n' % r)
        f.write(']\n\n')
        f.write('# 预先把亮点摊成坐标，draw 里只做 plot，省得每帧重新解析字符串\n')
        f.write('_PTS = (\n')
        line = '    '
        for i, (x, y) in enumerate(pts):
            item = '(%d,%d),' % (x, y)
            if len(line) + len(item) > 92:
                f.write(line + '\n')
                line = '    '
            line += item
        if line.strip():
            f.write(line + '\n')
        f.write(')\n\n\n')
        f.write('def draw(fb, x=0, y=0, c=1):\n')
        f.write('    """把立绘画到 fb 上，左上角在 (x, y)"""\n')
        f.write('    for px, py in _PTS:\n')
        f.write('        fb.pixel(x + px, y + py, c)\n')
    print('写出:', path, '%dx%d, %d 个亮点' % (w, h, len(pts)))


if __name__ == '__main__':
    c = Canvas()
    draw(c)
    outdir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    write_png(os.path.join(outdir, '_anim_out', 'doll_v1.png'), c, 4)
    emit_py(c, os.path.join(outdir, 'firmware', 'c3', 'doll.py'))
    print('ok')
