# -*- coding: utf-8 -*-
"""透明屏诊断图案：停 60 秒，专门用来数高度、看方向。
"""
import sys

import deploy_c3 as d

CODE = """
import time
import ssd1309_spi
d = ssd1309_spi.SSD1309()
fb = d.fb
d.fill(0)
# 外框：四周都齐 = 64 高；底边缺一条 = 56 高
fb.rect(0, 0, 128, 64, 1)
# 右边刻度梯：8 格，数得出几格就知道哪一行开始看不见
for i in range(8):
    fb.hline(108, i * 8 + 2, 18, 1)
fb.text('SSD1309', 6, 6, 1)
fb.text('SPI OK', 6, 20, 1)
fb.text('L', 4, 50, 1)
fb.text('R', 118, 50, 1)
d.show()
print('DIAG ON 60s')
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
