# sensors.py —— 后加的三样件：DHT22 温湿度 / HC-SR501 人体感应 / WS2812B 灯带
#
# 原则：接了就工作，没接就安静跳过。
# 没插件、没装库、引脚写错、读失败——一律只打印一行然后继续跑，
# 绝不让主循环崩掉（屏幕那条路本来就已经很脆了）。
#
# 接线（C3 Super Mini，2026-11-22）：
#   DHT22     VCC→3.3  GND→G   DATA→GPIO6   模块自带 10k 上拉，不用再加电阻
#   HC-SR501  VCC→5V   GND→G   OUT →GPIO7   模块必须吃 5V，输出是 3.3V 电平，安全
#   WS2812B   VCC→5V（独立供电，务必共地） GND→G  DIN→GPIO10（串 330Ω 电阻）

import time
from machine import Pin

try:
    import dht
except ImportError:
    dht = None

try:
    import neopixel
except ImportError:
    neopixel = None


# 情绪 → 灯带颜色（RGB 0-255，实际输出前再乘亮度系数）
# 亮度系数 0.25 时算过电流：最亮的橙色约 250mA，加板子本身约 370mA，USB 扛得住。
MOOD_RGB = {
    "happy":     (255, 110, 0),     # 橙：高兴（只用 RG 两通道，电流省一半）
    "loving":    (255, 0, 80),      # 品红：被摸头 / 黏人
    "sleepy":    (0, 10, 60),       # 深蓝：困
    "angry":     (255, 0, 0),       # 正红：生气
    "sad":       (0, 40, 180),      # 蓝：低落
    "crying":    (0, 30, 130),
    "thinking":  (0, 120, 200),     # 青：在想事
    "surprised": (200, 200, 200),   # 冷白：被吓到
    "neutral":   (40, 40, 90),      # 暗蓝紫：平时，很暗，不吵
}


def _f1(v):
    """保留一位小数；MicroPython 少数版本不认 {:.1f}，兜底成 str。"""
    try:
        return "{:.1f}".format(v)
    except Exception:
        return str(v)


class Env:
    """DHT22。手册要求两次读取至少隔 2 秒，这里给 5 秒，稳一点。"""

    def __init__(self, cfg):
        self.temp = None
        self.hum = None
        self.ok = False
        self._last = 0
        self._sensor = None
        pin = getattr(cfg, "DHT_PIN", None)
        if dht is None:
            print("sensors: 固件里没有 dht 模块，跳过温湿度")
            return
        if pin is None:
            return
        try:
            self._sensor = dht.DHT22(Pin(pin))
            self.ok = True
            print("sensors: DHT22 在 GPIO%s" % pin)
        except Exception as e:
            print("sensors: DHT22 初始化失败", e)

    def poll(self, now):
        if not self.ok:
            return
        if time.ticks_diff(now, self._last) < 5000:
            return
        self._last = now
        try:
            self._sensor.measure()
            self.temp = self._sensor.temperature()
            self.hum = self._sensor.humidity()
        except Exception:
            # 读失败很常见（刚上电、供电抖一下），保留上次的值，别清空
            pass

    def text(self):
        if self.temp is None:
            return "T --"
        if self.hum is None:
            return "T {}C".format(_f1(self.temp))
        return "T {}C H {}%".format(_f1(self.temp), int(self.hum))

    def short(self):
        """挤在大脸页下面那一行用的紧凑写法：26.0C 52%"""
        if self.temp is None:
            return "--.-C --%"
        if self.hum is None:
            return "{}C".format(_f1(self.temp))
        return "{}C {}%".format(_f1(self.temp), int(self.hum))


class Pir:
    """HC-SR501。触发一次算一次，冷却期内不重复报，免得她一直开口。"""

    def __init__(self, cfg):
        self.ok = False
        self.count = 0
        self.near = False
        self._pin = None
        self._edge = 0
        self._gone = False
        self._quiet_since = time.ticks_ms()   # 上次"没人"的时刻
        self._visit_quiet_ms = getattr(cfg, "PIR_VISIT_QUIET_MS", 60000)
        self._cooldown = getattr(cfg, "PIR_COOLDOWN_MS", 120000)
        # 上电第一分钟内 PIR 在预热，输出不可信，所以把起点设成开机时刻
        self._last = time.ticks_ms()
        pin = getattr(cfg, "PIR_PIN", None)
        if pin is None:
            return
        try:
            # 必须加 PULL_DOWN：没接线的时候这个脚是悬空的，悬空输入会乱抖，
            # 一抖就会误判"有人靠近"、让她在 QQ 上开口。下拉之后悬空读 0。
            # 接了 HC-SR501 也不影响——模块输出是推挽的，下拉只是兜底。
            self._pin = Pin(pin, Pin.IN, Pin.PULL_DOWN)
            self.ok = True
            # 2026-11-22：上升沿用中断记时间戳，主循环在跑网络请求时也不会漏掉
            # （原来靠轮询，碰上阻塞的 HTTP 要等好几秒才反应过来，显得"感应很慢"）
            try:
                self._pin.irq(trigger=Pin.IRQ_RISING, handler=self._on_edge)
            except Exception as e:
                print("sensors: PIR 中断挂不上，退回轮询", e)
            print("sensors: 人体感应 在 GPIO%s" % pin)
        except Exception as e:
            self._pin = None
            print("sensors: PIR 初始化失败", e)

    def _on_edge(self, p):
        # 中断里只记时间戳，别做别的（MicroPython 的中断上下文很窄）
        self._edge = time.ticks_ms()

    def poll(self, now):
        """从'没人'变成'有人'的这一轮返回 True。只管表情，不限频。"""
        if not self.ok:
            return False
        if self._edge:
            self._edge = 0
            # 2026-11-22：不能来一次边沿算一次——人坐在旁边稍微动一下，
            # 模块会反复"有人/没人"，一天能吹出几百次。只有"安静够久之后又来人了"
            # 才算新的一次到访，抖动一律忽略。
            if time.ticks_diff(now, self._quiet_since) > self._visit_quiet_ms:
                self.near = True
                self.count += 1
                return True
            self.near = True
            return False
        try:
            if not self._pin.value():
                if self.near:
                    self.near = False
                    self._gone = True       # 人走了，等主循环来取
                self._quiet_since = now
        except Exception:
            pass
        return False

    def level(self):
        """此刻有没有人（直接读电平，不依赖边沿）。灯带用它，
        就算模块输出一直挂着高、没有新边沿，灯也照样跟着亮。"""
        if not self.ok:
            return False
        try:
            return self._pin.value() == 1
        except Exception:
            return False

    def gone(self):
        """人刚离开的这一轮返回 True（只报一次）"""
        if self._gone:
            self._gone = False
            return True
        return False

    def can_report(self, now):
        """够不够久，能不能为这次靠近给她发 QQ（限频只管发消息，不管表情）"""
        if time.ticks_diff(now, self._last) < self._cooldown:
            return False
        self._last = now
        return True

    def status(self):
        if not self.ok:
            return "PIR --"
        return "PIR {} x{}".format("NEAR" if self.near else "-", self.count)


class Strip:
    """WS2812B。亮度压在 LED_STRIP_LEVEL 以下，30 颗全亮也就 0.3A。

    注意：灯带一定要独立 5V 供电并和板子共地，
    从板子的 5V 脚取电会把 USB 或稳压器拖死。
    """

    def __init__(self, cfg):
        self.ok = False
        self.np = None
        self.n = int(getattr(cfg, "LED_STRIP_COUNT", 0) or 0)
        self.level = getattr(cfg, "LED_STRIP_LEVEL", 0.25) or 0.25
        self._last_mood = None
        self._last_c = None
        pin = getattr(cfg, "LED_STRIP_PIN", None)
        if neopixel is None:
            print("sensors: 固件里没有 neopixel 模块，跳过灯带")
            return
        if pin is None or self.n <= 0:
            return
        try:
            self.np = neopixel.NeoPixel(Pin(pin), self.n)
            self.ok = True
            print("sensors: 灯带 %d 颗 在 GPIO%s" % (self.n, pin))
            self.show((0, 0, 0))
        except Exception as e:
            print("sensors: 灯带初始化失败", e)

    def show(self, rgb):
        if not self.ok or self.np is None:
            return
        k = self.level
        c = (int(rgb[0] * k), int(rgb[1] * k), int(rgb[2] * k))
        try:
            for i in range(self.n):
                self.np[i] = c
            self.np.write()
        except Exception as e:
            # 写失败多半是数据线接触不良，报一次就不再来回刷屏
            print("sensors: 灯带写失败", e)
            self.ok = False

    def _write(self, c):
        if not self.ok or self.np is None:
            return
        if c == self._last_c:
            return                      # 没变就别重写，省 CPU
        self._last_c = c
        try:
            for i in range(self.n):
                self.np[i] = c
            self.np.write()
        except Exception as e:
            print("sensors: 灯带写失败", e)
            self.ok = False

    def paint(self, mood, k=1.0):
        """按情绪着色，k 是这一刻的亮度系数（0~1）。"""
        rgb = MOOD_RGB.get(mood, MOOD_RGB["neutral"])
        kk = self.level * k
        self._write((int(rgb[0] * kk), int(rgb[1] * kk), int(rgb[2] * kk)))

    def solid(self, rgb):
        """强制一个颜色（语音命令用），仍然是同一个亮度上限。"""
        k = self.level
        self._write((int(rgb[0] * k), int(rgb[1] * k), int(rgb[2] * k)))

    def off(self):
        self._write((0, 0, 0))

    def by_mood(self, mood):
        if not self.ok or mood == self._last_mood:
            return
        self._last_mood = mood
        self.paint(mood, 0.6)
