# ui.py —— 屏幕封装
# 屏幕没接、接错、坏了，都不会让程序崩，也不会卡住。
#
# 两块屏：
#   config.SCREEN = "i2c"      → 原来那块 1.3 寸 I2C 屏（GPIO4/5，页寻址）
#   config.SCREEN = "spi1309"  → 新买的 1.51 寸透明屏（7 针 SPI，SSD1309）
# 透明屏起不来会自动退回 I2C，选错也不会黑屏。
#
# 两个注意点（都是踩出来的）：
# 1. 不要用 i2c.scan() 扫全表，总线浮空时会卡十几秒。
# 2. 用 oled_p（页寻址），不要用 ssd1306.py（水平寻址）——
#    很多 1.3 寸模块只认页寻址，水平寻址写进去的数据会被全部丢弃，屏幕全黑。

try:
    from oled_p import OLED
except ImportError:
    OLED = None

try:
    from ssd1309_spi import SSD1309
except ImportError:
    SSD1309 = None

ADDRS = (0x3C, 0x3D)


class Screen:
    def __init__(self, i2c, cfg):
        self.ok = False
        self.dev = None

        if getattr(cfg, "SCREEN", "i2c") == "spi1309":
            self._init_spi(cfg)
            if self.ok:
                return
            print("透明屏没起来，退回 I2C")

        self._init_i2c(i2c, cfg)

    # ---------- 透明屏（SPI）----------
    def _init_spi(self, cfg):
        if SSD1309 is None:
            print("屏幕: 跳过（没有 ssd1309_spi）")
            return
        try:
            self.dev = SSD1309(
                sck=getattr(cfg, "TFT_SCK", 0),
                mosi=getattr(cfg, "TFT_MOSI", 1),
                cs=getattr(cfg, "TFT_CS", 3),
                dc=getattr(cfg, "TFT_DC", 20),
                res=getattr(cfg, "TFT_RES", 21),
                w=cfg.OLED_W, h=cfg.OLED_H,
                baud=getattr(cfg, "TFT_BAUD", 4000000))
        except Exception as e:
            self.dev = None
            print("透明屏初始化异常:", e)
            return
        # SPI 是只写的，发出去没异常不代表屏收到了，所以这里只能信 ok 标志
        if not self.dev.ok:
            self.dev = None
            return
        self.ok = True
        print("屏幕 OK, SPI 透明屏 %dx%d" % (cfg.OLED_W, cfg.OLED_H))

    # ---------- 老屏（I2C）----------
    def _init_i2c(self, i2c, cfg):
        if i2c is None or OLED is None:
            print("屏幕: 跳过（%s）" % ("无 I2C" if i2c is None else "无驱动"))
            return
        for addr in ADDRS:
            try:
                self.dev = OLED(i2c, addr=addr, w=cfg.OLED_W, h=cfg.OLED_H)
                self.ok = True
                print("屏幕 OK, 页寻址, addr=0x%02x" % addr)
                return
            except Exception as e:
                self.dev = None
                print("屏幕 0x%02x 失败: %s" % (addr, e))
        print("屏幕失败: 检查接线（VCC/GND/SCK/SDA 顺序）")

    def page(self, title, lines):
        """标题 + 最多 4 行正文"""
        if not self.ok:
            return
        try:
            d = self.dev
            d.fill(0)
            d.text(title[:16], 0, 0)
            d.hline(0, 11, 128, 1)
            y = 16
            for s in lines:
                if y > 56:
                    break
                d.text(str(s)[:16], 0, y)
                y += 12
            d.show()
        except Exception as e:
            print("画屏失败:", e)
            self.ok = False

    def message(self, text):
        if not self.ok:
            return
        try:
            self.dev.fill(0)
            self.dev.text(str(text)[:16], 0, 28)
            self.dev.show()
        except Exception:
            self.ok = False
