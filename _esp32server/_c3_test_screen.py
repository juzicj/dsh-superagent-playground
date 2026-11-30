import time
from machine import Pin, SoftI2C
import ssd1306

i2c = SoftI2C(scl=Pin(5), sda=Pin(4), freq=400000)
print("scan", [hex(a) for a in i2c.scan()])

d = ssd1306.SSD1306_I2C(128, 64, i2c, addr=0x3C)
print("init done")

# 最大对比度 + 全屏点亮
try:
    d.contrast(0xFF)
except Exception as e:
    print("contrast err", e)

d.fill(1)
d.show()
print("WHITE")
time.sleep(2)

d.fill(0)
d.show()
print("BLACK")
time.sleep(1)

# 画个粗框 + 大字，方便看有没有内容
d.fill(0)
d.rect(0, 0, 128, 64, 1)
d.rect(1, 1, 126, 62, 1)
d.text("HELLO", 34, 24, 1)
d.text("C3", 52, 38, 1)
d.show()
print("TEXT")
