# 表情巡演：21 种情绪挨个显示一遍
import time
from machine import Pin, SoftI2C
import config
import face
from oled_p import OLED

i2c = SoftI2C(scl=Pin(config.SCL_PIN), sda=Pin(config.SDA_PIN), freq=20000)
d = OLED(i2c, addr=0x3C, w=128, h=64)


class S:
    pass


s = S()
s.ok = True
s.dev = d

ORDER = [
    "neutral", "happy", "laughing", "funny", "silly", "confident",
    "cool", "winking", "kissy", "loving", "delicious", "relaxed",
    "thinking", "confused", "surprised", "shocked",
    "angry", "sad", "crying", "embarrassed", "sleepy",
]

for i, mood in enumerate(ORDER):
    print(i, mood)
    # 每种情绪画 3 帧：能看出呼吸和不眨眼/眨眼
    for f in range(3):
        face.render(s, mood, blink=(f == 2), talk=0, footer="%d/21" % (i + 1), frame=i * 3 + f)
        time.sleep_ms(300)
print("DONE")
