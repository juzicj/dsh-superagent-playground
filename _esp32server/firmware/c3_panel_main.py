# main.py —— ESP32-C3 按键面板
# 刷好 MicroPython 后把本文件放进板子根目录，上电就会连 WiFi 并监听 BOOT 键。
# 短按：她在 QQ 上找他；长按（>0.8 秒）：让她唱一首。

import time
import network
import machine
from machine import Pin

WIFI_SSID = "YOUR_WIFI_SSID"
WIFI_PASS = "YOUR_WIFI_PASSWORD"
SERVER = "http://YOUR_PC_LAN_IP:15510/button"

try:
    import urequests as requests
except ImportError:
    import requests

led = Pin(12, Pin.OUT)          # C3 板载小灯，连上闪一下
led.off()

# C3 的 BOOT 键就是 GPIO9，低电平按下
btn = Pin(9, Pin.IN, Pin.PULL_UP)

wlan = network.WLAN(network.STA_IF)
wlan.active(True)


def connect():
    if wlan.isconnected():
        return True
    print("连 WiFi:", WIFI_SSID)
    wlan.connect(WIFI_SSID, WIFI_PASS)
    for _ in range(40):
        if wlan.isconnected():
            print("已连接:", wlan.ifconfig()[0])
            return True
        time.sleep(0.5)
    print("WiFi 连不上")
    return False


def send(event):
    print("按键:", event)
    try:
        r = requests.post(SERVER, json={"btn": 1, "event": event}, timeout=6)
        print("响应:", r.status_code)
        r.close()
    except Exception as e:  # noqa: BLE001
        print("发送失败:", e)


connect()
if wlan.isconnected():
    led.on()
    time.sleep(0.3)
    led.off()

last = btn.value()
pressed_at = time.ticks_ms()

while True:
    now_value = btn.value()
    if now_value == 0 and last == 1:
        pressed_at = time.ticks_ms()
    elif now_value == 1 and last == 0:
        duration = time.ticks_diff(time.ticks_ms(), pressed_at)
        if not wlan.isconnected():
            connect()
        send("long" if duration > 800 else "short")
    last = now_value
    time.sleep_ms(20)
