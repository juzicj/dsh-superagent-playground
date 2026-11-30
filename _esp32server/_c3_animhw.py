# -*- coding: utf-8 -*-
"""在板子上直接播一整段动画（不需要 WiFi），顺便量一下真实帧率。
用法: python _c3_animhw.py [片段名] [帧数]
      python _c3_animhw.py happy 60
"""
import sys

import deploy_c3 as d

NAME = sys.argv[1] if len(sys.argv) > 1 else "happy"
FRAMES = int(sys.argv[2]) if len(sys.argv) > 2 else 60
FREQ = int(sys.argv[3]) if len(sys.argv) > 3 else 0     # 0 = 用 config 里的

CODE = """
import time
from machine import SoftI2C, Pin
import config, anim, oled_p
freq = %d or config.I2C_FREQ
print('I2C', freq)
i2c = SoftI2C(scl=Pin(config.SCL_PIN), sda=Pin(config.SDA_PIN), freq=freq)
d = oled_p.OLED(i2c, config.OLED_ADDR, config.OLED_W, config.OLED_H)
anim.load('/anims')
c = anim.CLIPS['%s']
t0 = time.ticks_ms()
for i in range(%d):
    c.read(i, d.buf)
    d.show()
dt = time.ticks_diff(time.ticks_ms(), t0)
print('PLAYED', %d, 'frames in', dt, 'ms =', round(%d * 1000.0 / max(dt, 1), 1), 'fps')
""" % (FREQ, NAME, FRAMES, FRAMES, FRAMES)

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    print("播 %s 共 %d 帧..." % (NAME, FRAMES))
    ok, txt = d.exec_raw(ser, CODE, timeout=40)
    print(txt.replace("OK", "").strip())
    print("复位回正常模式...")
    try:
        d.exec_raw(ser, "import machine\nmachine.reset()", timeout=3)
    except Exception:
        pass
finally:
    try:
        ser.close()
    except Exception:
        pass
