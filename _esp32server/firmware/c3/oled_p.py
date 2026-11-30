# oled_p.py —— 页寻址模式驱动的 OLED（兼容 SH1106 / 部分 SSD1306 模块）
# 为什么不用 ssd1306.py：那个用的是水平寻址模式(0x20,0x00)，
# 有些 1.3 寸模块只认页寻址，写进去的数据会全部丢弃（屏幕全黑）。
import framebuf


class OLED:
    def __init__(self, i2c, addr=0x3C, w=128, h=64):
        self.i2c = i2c
        self.addr = addr
        self.w = w
        self.h = h
        self.pages = h // 8
        self.buf = bytearray(self.w * self.pages)
        self.fb = framebuf.FrameBuffer(self.buf, self.w, self.h, framebuf.MONO_VLSB)
        self._init()

    def _cmd(self, *cs):
        for c in cs:
            self.i2c.writeto(self.addr, bytes([0x00, c]))

    def _init(self):
        # 上电时序
        for c in (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
                  0x8D, 0x14,        # 电荷泵
                  0x20, 0x02,        # ★ 页寻址模式（关键）
                  0xA1, 0xC8, 0xDA, 0x12,
                  0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40,
                  0xA4, 0xA6, 0xAF):
            self._cmd(c)
        self.fill(0)
        self.show()

    def show(self):
        for p in range(self.pages):
            self._cmd(0xB0 | p)     # 页地址
            self._cmd(0x00)         # 列低 4 位
            self._cmd(0x10)         # 列高 4 位
            start = p * self.w
            self.i2c.writeto(self.addr, bytes([0x40]) + self.buf[start:start + self.w])

    def display_on(self):
        self._cmd(0xAF)

    def display_off(self):
        self._cmd(0xAE)

    def contrast(self, v):
        self._cmd(0x81, v & 0xFF)

    def fill(self, c):
        self.fb.fill(c)

    def text(self, s, x, y, c=1):
        self.fb.text(str(s), x, y, c)

    def hline(self, x, y, w, c=1):
        self.fb.hline(x, y, w, c)

    def rect(self, x, y, w, h, c=1):
        self.fb.rect(x, y, w, h, c)

    def fill_rect(self, x, y, w, h, c=1):
        self.fb.fill_rect(x, y, w, h, c)
