# 降低 I2C 速度再写显存
import time
from machine import Pin, SoftI2C

for FREQ in (100000, 50000, 20000):
    print("=== FREQ", FREQ, "===")
    i2c = SoftI2C(scl=Pin(5), sda=Pin(4), freq=FREQ)
    ADDR = 0x3C
    try:
        print("scan", [hex(a) for a in i2c.scan()])
    except Exception as e:
        print("scan err", e)
        continue

    def cmd(*cs):
        for c in cs:
            i2c.writeto(ADDR, bytes([0x00, c]))

    try:
        for c in (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
                  0x8D, 0x14, 0x20, 0x02,
                  0xA1, 0xC8, 0xDA, 0x12,
                  0x81, 0xFF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF):
            cmd(c)
        # 全页写 0xFF
        for p in range(8):
            cmd(0xB0 | p)
            cmd(0x00)
            cmd(0x10)
            i2c.writeto(ADDR, bytes([0x40]) + bytes([0xFF]) * 128)
        print("  写入完成")
    except Exception as e:
        print("  写失败:", e)
    time.sleep(2.5)

print("DONE")
