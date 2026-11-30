# 强制全亮测试：0xA5 = entire display ON（绕过显存，所有像素点亮）
import time
import framebuf
from machine import Pin, SoftI2C

i2c = SoftI2C(scl=Pin(5), sda=Pin(4), freq=400000)
ADDR = 0x3C
print("scan", [hex(a) for a in i2c.scan()])


def cmd(*cs):
    for c in cs:
        i2c.writeto(ADDR, bytes([0x00, c]))


# --- 先按 SSD1306 完整初始化（含电荷泵）---
for c in (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
          0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8, 0xDA, 0x12,
          0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF):
    cmd(c)
print("SSD1306 init done")

cmd(0xA5)          # ★ 强制全亮
print("FORCE ALL ON -> 看屏幕")
time.sleep(3)
cmd(0xA4)          # 恢复正常
time.sleep(0.5)

# --- 再试 SH1106 的 DC-DC 命令 ---
cmd(0xAD, 0x8B)
cmd(0xAF)
cmd(0xA5)
print("SH1106 DC-DC + ALL ON -> 再看")
time.sleep(3)
cmd(0xA4)

# --- 对比度扫一遍，配合全白显存 ---
buf = bytearray(128 * 8)
fb = framebuf.FrameBuffer(buf, 128, 64, framebuf.MONO_VLSB)
fb.fill(1)


def flush():
    for page in range(8):
        cmd(0xB0 | page)
        cmd(0x00)
        cmd(0x10)
        i2c.writeto(ADDR, bytes([0x40]) + buf[page * 128:(page + 1) * 128])


for v in (0xCF, 0xFF, 0x8F, 0x3F, 0x0F, 0xFF):
    cmd(0x81, v)
    flush()
    print("contrast", hex(v))
    time.sleep(1.2)

print("DONE")
