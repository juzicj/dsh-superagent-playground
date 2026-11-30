# -*- coding: utf-8 -*-
"""把真正的 CLOCK 页画到透明屏上，停 60 秒。
用的是板子上同一份 face.py，所以看到的就是最终效果。
"""
import sys

import deploy_c3 as d

CODE = """
import time
import face
import ssd1309_spi

d = ssd1309_spi.SSD1309()

class S:
    pass

s = S()
s.ok = True
s.dev = d

t = time.localtime(time.time() + 8 * 3600)
hhmm = '%02d:%02d' % (t[3], t[4])
mmdd = '%02d-%02d' % (t[1], t[2])

face.render(s, 'neutral', page=6, clock=mmdd, big=hhmm)
print('CLOCK PAGE ON ->', hhmm)
time.sleep(60)
"""

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    ok, txt = d.exec_raw(ser, CODE, timeout=90)
    print(txt.strip())
    try:
        d.exec_raw(ser, "import machine\nmachine.reset()", timeout=3)
    except Exception:
        pass
finally:
    try:
        ser.close()
    except Exception:
        pass
