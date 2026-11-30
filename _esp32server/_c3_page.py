# -*- coding: utf-8 -*-
"""在透明屏上单独显示某一页，停 N 秒，然后复位。
用法: python _c3_page.py <页号> [秒数]
      0=DOLL 1=FACE 2=INFO 3=SYS 4=SRV 5=ENV 6=CLOCK
"""
import sys

import deploy_c3 as d

PAGE = int(sys.argv[1]) if len(sys.argv) > 1 else 0
SECS = int(sys.argv[2]) if len(sys.argv) > 2 else 30

TEMPLATE = r"""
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
hhmm = '%02d:%02d' % ($T[3], $T[4])
mmdd = '%02d-%02d' % ($T[1], $T[2])

face.render(s, 'happy', page=$PAGE, blink=False, talk=0, frame=0,
            status='READY', clock=hhmm, big=hhmm,
            info=['1'], action=None, subtitle=None)
print('PAGE $PAGE ON, showing $SECS s')
time.sleep($SECS)
"""

code = (TEMPLATE
        .replace('$T', 't')
        .replace('$PAGE', str(PAGE))
        .replace('$SECS', str(SECS)))

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    ok, txt = d.exec_raw(ser, code, timeout=SECS + 30)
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
