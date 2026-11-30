# -*- coding: utf-8 -*-
"""在板子上直接渲染 CLOCK 页，验证 bigclock 在真机 framebuf 上不报错。
"""
import sys

import deploy_c3 as d

CODE = """
import time
from machine import SoftI2C, Pin
import config, face, oled_p
i2c = SoftI2C(scl=Pin(config.SCL_PIN), sda=Pin(config.SDA_PIN), freq=config.I2C_FREQ)
class S:
    pass
s = S()
s.ok = True
s.dev = oled_p.OLED(i2c, config.OLED_ADDR, config.OLED_W, config.OLED_H)
face.render(s, 'neutral', page=6, clock='11-23', big='22:58')
print('PAGE6 OK')
time.sleep(1)
face.render(s, 'happy', page=1, blink=False, talk=0, frame=0,
            status='READY', clock='22:58', info=['1'], action=None, subtitle=None)
print('PAGE1 OK')
"""

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    ok, txt = d.exec_raw(ser, CODE, timeout=20)
    print(txt.replace("OK", "").strip())
    try:
        d.exec_raw(ser, "import machine\nmachine.reset()", timeout=3)
    except Exception:
        pass
finally:
    try:
        ser.close()
    except Exception:
        pass
