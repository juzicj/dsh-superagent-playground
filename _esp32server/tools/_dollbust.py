# -*- coding: utf-8 -*-
"""大肥鱼 · 胸像版（head and shoulders）。头占满屏，细节全堆在脸上。"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from _dollbuild import Canvas, write_png  # noqa: E402

W, H = 128, 64


def draw(c):
    c.fill(0)

    # ── 呆毛：一个大问号式的环 ──
    c.line(64, 12, 64, 5)
    c.line(64, 5, 60, 2)
    c.line(60, 2, 55, 3)
    c.line(55, 3, 53, 7)
    c.line(53, 7, 56, 10)

    # ── 头发外轮廓：蓬松的一大团（左右用波浪边）──
    c.arc(64, 32, 34, 30, 4, 40, 1, thick=2)
    # 左侧波浪发
    c.line(30, 34, 26, 44)
    c.line(26, 44, 30, 50)
    c.line(30, 50, 26, 58)
    c.line(26, 58, 30, 63)
    # 右侧波浪发
    c.line(98, 34, 102, 44)
    c.line(102, 44, 98, 50)
    c.line(98, 50, 102, 58)
    c.line(102, 58, 98, 63)

    # ── 脸：一个大椭圆，只描边 ──
    c.ellipse(64, 34, 24, 23, 1, filled=False, thick=2)

    # ── 刘海：几撮从发际线垂下来，遮住额头中间一点 ──
    c.line(46, 16, 50, 28)
    c.line(54, 12, 56, 26)
    c.line(62, 11, 62, 24)
    c.line(70, 12, 72, 26)
    c.line(78, 16, 76, 28)
    c.line(50, 28, 56, 22)
    c.line(76, 28, 72, 22)

    # ── 蕾丝发带：一条宽腰带，外缘做波浪 ──
    c.arc(64, 34, 27, 26, 6, 12, 1, thick=2)
    c.arc(64, 34, 30, 29, 4, 10, 1, thick=1)
    for x in range(44, 86, 5):
        c.ellipse(x, 6, 2, 2, 1, filled=False, thick=1)

    # ── 眼睛：大，带高光。这是她最认得出的一处 ──
    c.ellipse(52, 38, 7, 9, 1, filled=True)
    c.ellipse(76, 38, 7, 9, 1, filled=True)
    # 高光：左上角挖一个 3x3 的方块，再挖一个小点
    c.fill_rect(47, 32, 49, 34, 0)
    c.fill_rect(71, 32, 73, 34, 0)
    c.plot(52, 44, 0)
    c.plot(76, 44, 0)
    # 上睫毛：眼睛顶部一条横线
    c.line(45, 29, 59, 29)
    c.line(69, 29, 83, 29)

    # ── 嘴：小小一个笑 ──
    c.line(62, 50, 63, 51)
    c.line(63, 51, 64, 52)
    c.line(64, 52, 65, 51)
    c.line(65, 51, 66, 50)

    # ── 肩：从底边冒出来 ──
    c.line(44, 63, 52, 57)
    c.line(84, 63, 76, 57)
    c.line(52, 57, 76, 57)
    # 领口
    c.line(58, 57, 62, 60)
    c.line(70, 57, 66, 60)


def main():
    c = Canvas()
    draw(c)
    root = os.path.dirname(HERE)
    out = os.path.join(root, '_anim_out', 'doll_bust.png')
    write_png(out, c, 4)
    print('写出:', out)


if __name__ == '__main__':
    main()
