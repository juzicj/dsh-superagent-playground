# main.py —— ESP32-C3 副屏 + 按键面板
# 接线：OLED VCC->3V3  GND->GND  SCL->GPIO5  SDA->GPIO4
# 文件：main.py + ssd1306.py 两个都放进板子根目录
# 按键：板载 BOOT = GPIO9（低电平按下）

import time
import network
import machine
from machine import Pin, I2C, SoftI2C

try:
    import urequests as requests
except ImportError:
    import requests

# ---------------- 要改的地方 ----------------
WIFI_SSID = "YOUR_WIFI_SSID"
WIFI_PASS = "YOUR_WIFI_PASSWORD"
SERVER = "http://YOUR_PC_LAN_IP:15510/button"
SDA_PIN = 4
SCL_PIN = 5
OLED_ADDR = 0x3C      # 扫不到就换 0x3D
# --------------------------------------------

led = Pin(8, Pin.OUT)          # C3 板载小灯（多数 SuperMini 是 GPIO8，低电平亮）
led.off()

btn = Pin(9, Pin.IN, Pin.PULL_UP)   # BOOT 键

# ---------------- 屏幕 ----------------
oled = None
try:
    i2c = SoftI2C(scl=Pin(SCL_PIN), sda=Pin(SDA_PIN), freq=400000)
    scan = i2c.scan()
    print("I2C 扫到:", [hex(a) for a in scan])
    if OLED_ADDR not in scan and scan:
        OLED_ADDR = scan[0]
    import ssd1306
    oled = ssd1306.SSD1306_I2C(128, 64, i2c, addr=OLED_ADDR)
    print("屏幕 OK")
except Exception as e:
    print("屏幕失败:", e)
    oled = None


def show(lines, title=None):
    """lines: 最多 4 行字符串，自动截断"""
    if oled is None:
        return
    try:
        oled.fill(0)
        y = 0
        if title:
            oled.text(title[:16], 0, y)
            y += 12
            oled.hline(0, y, 128, 1)
            y += 6
        for s in lines:
            if y > 56:
                break
            oled.text(str(s)[:16], 0, y)
            y += 12
        oled.show()
    except Exception as e:
        print("画屏失败:", e)


show(["开机中...", "正在连 WiFi"])

# ---------------- WiFi ----------------
wlan = network.WLAN(network.STA_IF)
wlan.active(True)


def connect():
    if wlan.isconnected():
        return True
    print("连 WiFi:", WIFI_SSID)
    wlan.connect(WIFI_SSID, WIFI_PASS)
    for _ in range(40):
        if wlan.isconnected():
            return True
        time.sleep(0.5)
    return False


IP = "未连接"
if connect():
    IP = wlan.ifconfig()[0]
    led.on()
    time.sleep(0.3)
    led.off()
    print("已连接:", IP)
else:
    print("WiFi 连不上")

# 对时（失败不影响）
try:
    import ntptime
    ntptime.settime()
    print("时间已同步")
except Exception as e:
    print("对时失败（不影响用）:", e)


def send(event):
    try:
        r = requests.post(SERVER, json={"btn": 1, "event": event}, timeout=6)
        code = r.status_code
        r.close()
        return code
    except Exception as e:
        return str(e)[:14]


# ---------------- 按键 ----------------
press_ms = 0
count = 0
last_event = "-"

while True:
    v = btn.value()
    if v == 0 and press_ms == 0:
        press_ms = time.ticks_ms()
    elif v == 1 and press_ms:
        held = time.ticks_diff(time.ticks_ms(), press_ms)
        press_ms = 0
        ev = "long" if held > 800 else "short"
        count += 1
        led.on()
        code = send(ev)
        led.off()
        last_event = "{} {}".format(ev, code)
        print("按键:", ev, "->", code)

    # 每秒刷一次屏
    try:
        t = time.localtime()
        clock = "{:02d}:{:02d}:{:02d}".format(t[3], t[4], t[5])
    except Exception:
        clock = "t+{}s".format(time.ticks_ms() // 1000)

    show([
        clock,
        "IP " + IP,
        "按键 {} 次".format(count),
        last_event,
    ], title="大肥鱼")

    time.sleep(0.25)
