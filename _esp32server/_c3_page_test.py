# 分段测试：判断显存写入到底通不通
import time
from machine import Pin, SoftI2C

i2c = SoftI2C(scl=Pin(5), sda=Pin(4), freq=400000)
ADDR = 0x3C
print("scan", [hex(a) for a in i2c.scan()])


def cmd(*cs):
    for c in cs:
        i2c.writeto(ADDR, bytes([0x00, c]))


def init():
    for c in (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
              0x8D, 0x14, 0x20, 0x02,        # 0x20,0x02 = 页寻址模式
              0xA1, 0xC8, 0xDA, 0x12,
              0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF):
        cmd(c)


def page_fill(page, value, colstart=0):
    cmd(0xB0 | page)
    cmd(colstart & 0x0F)
    cmd(0x10 | ((colstart >> 4) & 0x0F))
    i2c.writeto(ADDR, bytes([0x40]) + bytes([value]) * 128)


init()
print("init ok")

# 阶段 1：所有页全亮
for p in range(8):
    page_fill(p, 0xFF)
print("PHASE1 全亮")
time.sleep(3)

# 阶段 2：只在第 0 页（最上面 8 行）亮
for p in range(8):
    page_fill(p, 0x00)
page_fill(0, 0xFF)
print("PHASE2 只有最上面一条")
time.sleep(3)

# 阶段 3：只在第 7 页（最下面 8 行）亮
for p in range(8):
    page_fill(p, 0x00)
page_fill(7, 0xFF)
print("PHASE3 只有最下面一条")
time.sleep(3)

# 阶段 4：对比度拉满，第 3 页亮
cmd(0x81, 0xFF)
for p in range(8):
    page_fill(p, 0x00)
page_fill(3, 0xFF)
print("PHASE4 中间一条，对比度最大")
