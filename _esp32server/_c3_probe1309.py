# -*- coding: utf-8 -*-
"""给透明屏跑 probe：画一屏测试图案，然后在串口把结论打回来。
板子上用的是 firmware/c3/ssd1309_spi.py。
"""
import sys

import deploy_c3 as d

CODE = """
import time
import ssd1309_spi
print('--- probe start ---')
d = ssd1309_spi.probe()
if d:
    print('PROBE OK  w=%d h=%d ok=%s' % (d.w, d.h, d.ok))
    time.sleep(10)
else:
    print('PROBE FAIL  没认出来')
time.sleep(1)
"""

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL（板子可能没跑 MicroPython）")
        sys.exit(1)
    ok, txt = d.exec_raw(ser, CODE, timeout=40)
    print(txt.replace("OK", "").strip() if False else txt.strip())
    try:
        d.exec_raw(ser, "import machine\nmachine.reset()", timeout=3)
    except Exception:
        pass
finally:
    try:
        ser.close()
    except Exception:
        pass
