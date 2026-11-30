# -*- coding: utf-8 -*-
"""给 C3 来一次硬复位（machine.reset），比软复位更接近拔插电。
用法: python _c3_hardreset.py [读几秒]
"""
import sys
import time

import serial

SECS = int(sys.argv[1]) if len(sys.argv) > 1 else 25

s = serial.Serial("COM10", 115200, timeout=0.2)
time.sleep(0.5)
s.write(b"\x03\x03")
time.sleep(0.8)
s.reset_input_buffer()
s.write(b"import machine; machine.reset()\r\n")
time.sleep(0.5)
s.reset_input_buffer()

t0 = time.time()
buf = b""
while time.time() - t0 < SECS:
    c = s.read(256)
    if c:
        buf += c
s.close()
print(buf.decode("utf-8", "replace"))
