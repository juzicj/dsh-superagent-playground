# -*- coding: utf-8 -*-
"""扫串口并试试能不能打开。"""
import serial
from serial.tools import list_ports

for p in list_ports.comports():
    print("%-8s %-40s %s" % (p.device, p.description, p.hwid))

print("--- open test ---")
for dev in ("COM10", "COM7", "COM9", "COM8"):
    try:
        s = serial.Serial(dev, 115200, timeout=0.3)
        s.close()
        print("%-6s OK" % dev)
    except Exception as e:
        print("%-6s %s" % (dev, e))
