"""读 C3 串口输出。用法：
   python _c3_console.py COM10 12          读 12 秒
   python _c3_console.py COM10 12 --reset  先软复位再读
"""
import sys
import time

import serial

port = sys.argv[1] if len(sys.argv) > 1 else "COM10"
secs = float(sys.argv[2]) if len(sys.argv) > 2 else 10.0
do_reset = "--reset" in sys.argv

try:
    s = serial.Serial(port, 115200, timeout=0.3)
except Exception as e:
    print("OPEN_FAIL", e)
    sys.exit(2)

time.sleep(0.3)
s.reset_input_buffer()

if do_reset:
    s.write(b"\x03")      # Ctrl-C
    time.sleep(0.3)
    s.write(b"\x04")      # Ctrl-D 软复位
    time.sleep(0.2)

t0 = time.time()
buf = b""
while time.time() - t0 < secs:
    try:
        chunk = s.read(512)
    except Exception:
        break
    if chunk:
        buf += chunk
s.close()

print(buf.decode("utf-8", "replace"))
