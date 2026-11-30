import sys
import deploy_c3 as d

CODE = """
import time
import face
import ssd1309_spi

d = ssd1309_spi.SSD1309()

class S:
    pass

s = S()
s.ok = True
s.dev = d
face.render(s, 'neutral', page=0)
print('DOLL PAGE ON')
time.sleep(25)
"""

ser = d.open_port("COM10")
try:
    d.enter_raw(ser)
    ok, txt = d.exec_raw(ser, CODE, timeout=45)
    print(txt.strip())
    try:
        d.exec_raw(ser, "import machine\nmachine.reset()", timeout=3)
    except Exception:
        pass
finally:
    try:
        ser.close()
    except Exception:
        pass
