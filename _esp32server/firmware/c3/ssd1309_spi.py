# ssd1309_spi.py —— 1.51 寸透明 OLED（驱动 IC = SSD1309，7 针 4 线 SPI）
#
# 为什么要单独写一个：之前那块 1.3 寸屏是 I2C 的，这个新屏是 7 针 SPI
# （D0/D1 当 SCK/MOSI 用，外加 DC、RES、CS）。命令表不一样，不能直接换。
#
# 好处是 SPI 刷屏快得多：一帧 1024 字节，4MHz 下 2 毫秒，I2C 200k 要 65 毫秒。
#
# 接线（C3 Super Mini）：
#   GND → G      VDD → 3.3V（**只能 3.3V，接 5V 会烧，第一次通电前用万用表量**）
#   SDA/D0 → GPIO1（MOSI）    SCL/D1 → GPIO0（SCK）
#   D/C/A0 → GPIO20           RES/RST → GPIO21        CS → GPIO3
#
# 2026-11-23 的一个教训（屏还没到就先在板子上探出来了）：
#   MicroPython 的 SoftSPI **必须同时给 sck/mosi/miso**，少一个直接
#   ValueError: must specify all of sck/mosi/miso。C3 上能空出来的脚一共就
#   0/1/3/20/21，GPIO2 是 strapping 不能碰，没有多余的脚去喂 MISO。
#   → 改用硬件 SPI(1)。ESP32-C3 有 GPIO 矩阵，sck/mosi 可以指名到任意脚，
#     而且 write-only 不需要 miso。实测 SPI(1, sck=0, mosi=1) 建得起来。
#
# 已知待验证（屏到货后确认）：
#   1) 可视区到底是 128x64 还是 128x56。商品图写 128X56、规格写 128*64。
#      如果最底下一行 8 像素不亮，就是 56 的屏 → 把 h 改成 56。
#   2) 方向。A1/C8 这组是常见方向；上下颠倒就换 A0，左右镜像就换 C0。

from machine import Pin, SPI
import framebuf
import time


class SSD1309:
    def __init__(self, sck=0, mosi=1, cs=3, dc=20, res=21,
                 w=128, h=64, baud=4000000, spi_id=1):
        self.w = w
        self.h = h
        self.pages = h // 8
        # 硬件 SPI：write-only，不需要 miso
        self.spi = SPI(spi_id, baudrate=baud, polarity=0, phase=0,
                       sck=Pin(sck), mosi=Pin(mosi))
        self.cs = Pin(cs, Pin.OUT, value=1)
        self.dc = Pin(dc, Pin.OUT, value=0)
        self.res = Pin(res, Pin.OUT, value=1)
        self.buf = bytearray(w * self.pages)
        self.fb = framebuf.FrameBuffer(self.buf, w, h, framebuf.MONO_VLSB)
        self.ok = True
        try:
            self._reset()
            self._init()
        except Exception as e:
            print("屏幕初始化失败:", e)
            self.ok = False

    # ---------- 底层 ----------
    def _cmd(self, *cmds):
        self.dc.value(0)
        self.cs.value(0)
        try:
            self.spi.write(bytes(cmds))
        finally:
            self.cs.value(1)

    def _data(self, buf):
        self.dc.value(1)
        self.cs.value(0)
        try:
            self.spi.write(buf)
        finally:
            self.cs.value(1)

    def _reset(self):
        # SSD1309 的复位脉冲是必须的，不给这段经常第一次上电不亮
        self.res.value(1)
        time.sleep_ms(10)
        self.res.value(0)
        time.sleep_ms(20)
        self.res.value(1)
        time.sleep_ms(20)

    def _init(self):
        # SSD1309 标准上电序列，和 SSD1306 基本一致，差别在预充电 0xD9 和 VCOMH 0xDB
        self._cmd(0xAE)              # 关显示
        self._cmd(0xD5, 0x80)        # 时钟分频
        self._cmd(0xA8, 0x3F)        # 复用率 64
        self._cmd(0xD3, 0x00)        # 显示偏移 0
        self._cmd(0x40)              # 起始行 0
        self._cmd(0x8D, 0x14)        # 电荷泵开
        self._cmd(0x20, 0x02)        # 页寻址模式
        self._cmd(0xA1)              # 左右方向
        self._cmd(0xC8)              # 上下方向
        self._cmd(0xDA, 0x12)        # COM 引脚配置
        self._cmd(0x81, 0xCF)        # 对比度
        self._cmd(0xD9, 0xF1)        # 预充电周期
        self._cmd(0xDB, 0x40)        # VCOMH
        self._cmd(0xA4)              # 按显存显示（不是全亮）
        self._cmd(0xA6)              # 正显
        self._cmd(0xAF)              # 开显示
        self.fill(0)
        self.show()

    # ---------- 对外 ----------
    # 这几个方法和 oled_p.OLED 名字对齐，这样 ui.py / face.py 换屏时不用改一行
    def fill(self, c):
        self.fb.fill(c)

    def text(self, s, x, y, c=1):
        self.fb.text(str(s), x, y, c)

    def hline(self, x, y, w, c=1):
        self.fb.hline(x, y, w, c)

    def vline(self, x, y, h, c=1):
        self.fb.vline(x, y, h, c)

    def rect(self, x, y, w, h, c=1):
        self.fb.rect(x, y, w, h, c)

    def fill_rect(self, x, y, w, h, c=1):
        self.fb.fill_rect(x, y, w, h, c)

    def pixel(self, x, y, c=1):
        self.fb.pixel(x, y, c)

    def show(self):
        """整屏刷一帧。页寻址：每页先定地址再灌 128 字节。"""
        if not self.ok:
            return
        w = self.w
        try:
            for p in range(self.pages):
                self._cmd(0xB0 | p, 0x00, 0x10)
                self._data(self.buf[p * w:(p + 1) * w])
        except Exception as e:
            print("屏幕写失败:", e)
            self.ok = False

    def contrast(self, v):
        self._cmd(0x81, v & 0xFF)

    def display_on(self):
        self._cmd(0xAF)

    def display_off(self):
        self._cmd(0xAE)

    def deinit(self):
        try:
            self.display_off()
            self.spi.deinit()
        except Exception:
            pass


def probe(sck=0, mosi=1, cs=3, dc=20, res=21, h=64):
    """屏到了先跑这个。画一屏信息密集的图案，一眼能看出：亮度、方向、有没有缺行。

    用法（在板子的 REPL 里）：
        import ssd1309_spi
        d = ssd1309_spi.probe()
        # 如果最底下一行不亮 → 换成 probe(h=56)
    """
    d = SSD1309(sck, mosi, cs, dc, res, h=h)
    if not d.ok:
        print("没认出来：先量 VDD 是不是 3.3V，再核对 7 根针的顺序")
        return None

    fb = d.fb
    d.fill(0)
    fb.rect(0, 0, 128, h, 1)
    fb.text("SSD1309 OK", 6, 4, 1)
    fb.text("SPI h=%d" % h, 6, 16, 1)

    # 竖条：能看清 1px 是不是真的 1px，也顺便看有没有缺列
    for i in range(0, 120, 4):
        fb.vline(4 + i, 30, 1 + (i % 3) * 3, 1)
        fb.vline(4 + i, 40, 1 + (i % 3) * 3, 1)
    fb.text("0123456789"[:11], 6, 46, 1)

    # 底边画一条实线：这行看不见就说明是 128x56 的屏
    fb.hline(0, h - 2, 128, 1)
    d.show()
    print("测试图案画上去了：底边那条横线看得见吗？看不见就是 56 高的屏")
    return d
