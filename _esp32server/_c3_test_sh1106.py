# 直接按 SH1106 的时序驱动，不依赖 ssd1306.py
import time
import framebuf
from machine import Pin, SoftI2C

i2c = SoftI2C(scl=Pin(5), sda=Pin(4), freq=400000)
print("scan", [hex(a) for a in i2c.scan()])

ADDR = 0x3C


def cmd(*cs):
    for c in cs:
        i2c.writeto(ADDR, bytes([0x00, c]))


# SH1106 初始化
cmd(0xAE)              # display off
cmd(0xD5, 0x80)        # clock div
cmd(0xA8, 0x3F)        # multiplex 64
cmd(0xD3, 0x00)        # display offset
cmd(0x40)              # start line 0
cmd(0xAD, 0x8B)        # DC-DC on（SH1106 特有）
cmd(0x33)              # charge pump voltage
cmd(0xA1)              # segment remap
cmd(0xC8)              # com scan dec
cmd(0xDA, 0x12)        # com pins
cmd(0x81, 0xCF)        # contrast
cmd(0xD9, 0xF1)        # pre-charge
cmd(0xDB, 0x40)        # vcom
cmd(0xA4)              # entire display on
cmd(0xA6)              # normal (not inverted)
cmd(0xAF)              # display on
print("SH1106 init done")

buf = bytearray(128 * 8)
fb = framebuf.FrameBuffer(buf, 128, 64, framebuf.MONO_VLSB)


def flush():
    for page in range(8):
        cmd(0xB0 | page)   # page address
        cmd(0x02)          # low column = 2（SH1106 的 2 像素偏移）
        cmd(0x10)          # high column
        i2c.writeto(ADDR, bytes([0x40]) + buf[page * 128:(page + 1) * 128])


fb.fill(1)
flush()
print("WHITE")
time.sleep(2)

fb.fill(0)
fb.rect(0, 0, 128, 64, 1)
fb.rect(1, 1, 126, 62, 1)
fb.text("SH1106", 30, 20, 1)
fb.text("OK", 52, 36, 1)
flush()
print("TEXT")
