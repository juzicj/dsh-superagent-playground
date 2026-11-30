# -*- coding: utf-8 -*-
"""在板子上探一下 SPI 能力：有没有 SoftSPI、能不能只给 sck/mosi、硬件 SPI 有几个。
透明屏到货前先把这个不确定性干掉。
"""
import sys

import deploy_c3 as d

CODE = """
import machine
print('HAS SoftSPI', hasattr(machine, 'SoftSPI'))
print('HAS SPI', hasattr(machine, 'SPI'))
print('HAS SoftI2C', hasattr(machine, 'SoftI2C'))
import framebuf
print('MONO_VLSB', framebuf.MONO_VLSB, 'MONO_HLSB', framebuf.MONO_HLSB)

# 1) 只给 sck/mosi 行不行
try:
    from machine import SoftSPI, Pin
    s = SoftSPI(baudrate=2000000, polarity=0, phase=0, sck=Pin(0), mosi=Pin(1))
    print('SOFTSPI_OK no-miso')
    s.write(b'\\x00')
except Exception as e:
    print('SOFTSPI_ERR', type(e).__name__, e)

# 2) 补个假的 miso 呢
try:
    from machine import SoftSPI, Pin
    s = SoftSPI(baudrate=2000000, polarity=0, phase=0, sck=Pin(0), mosi=Pin(1), miso=Pin(2))
    print('SOFTSPI_OK with-miso')
except Exception as e:
    print('SOFTSPI_ERR2', type(e).__name__, e)

# 3) 硬件 SPI 建得起来吗
try:
    from machine import SPI, Pin
    h = SPI(1, baudrate=2000000, polarity=0, phase=0, sck=Pin(0), mosi=Pin(1))
    print('HWSPI_OK')
    h.deinit()
except Exception as e:
    print('HWSPI_ERR', type(e).__name__, e)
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
