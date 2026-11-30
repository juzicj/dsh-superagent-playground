# 自测：番茄钟页渲染
import time
from machine import Pin, SoftI2C
import config
import face
from oled_p import OLED

i2c = SoftI2C(scl=Pin(config.SCL_PIN), sda=Pin(config.SDA_PIN), freq=100000)
d = OLED(i2c, config.OLED_ADDR, 128, 64)


class S:
    pass


s = S()
s.ok = True
s.dev = d

for left in (1500, 900, 65, 5, 0):
    face.render(s, "neutral", page=5, frame=3, status="READY",
                clock="23:59", info=[], timer=(left, 1500))
    print("timer page", left)
    time.sleep_ms(900)

print("TIMER PAGE OK")
