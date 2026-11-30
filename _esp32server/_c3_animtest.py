# -*- coding: utf-8 -*-
"""远程点播一段动画，同时从串口捞板子的输出。
用法: python _c3_animtest.py [命令] [秒数]
      python _c3_animtest.py anim:happy/3 25
"""
import json
import sys
import time
import urllib.request

import serial

CMD = sys.argv[1] if len(sys.argv) > 1 else "anim:happy/3"
SECS = int(sys.argv[2]) if len(sys.argv) > 2 else 25
PORT = "COM10"
URL = "http://127.0.0.1:15510/cmd"

# 先看面板服务活着没
try:
    r = urllib.request.urlopen("http://127.0.0.1:15510/health", timeout=5)
    print("panel /health ->", r.status)
except Exception as e:
    print("panel 没起来:", e)
    sys.exit(1)

s = serial.Serial(PORT, 115200, timeout=0.2)
time.sleep(2.0)
s.reset_input_buffer()          # 万一开串口把它复位了，这段启动噪声丢掉
print("串口已开:", PORT)

body = json.dumps({"cmd": CMD}).encode()
req = urllib.request.Request(URL, data=body,
                             headers={"Content-Type": "application/json"},
                             method="POST")
try:
    r = urllib.request.urlopen(req, timeout=5)
    print("POST", CMD, "->", r.status, r.read()[:200])
except Exception as e:
    print("POST 失败:", e)

t0 = time.time()
buf = b""
while time.time() - t0 < SECS:
    c = s.read(256)
    if c:
        buf += c
s.close()

txt = buf.decode("utf-8", "replace")
print("---- 板子输出 ----")
print(txt if txt.strip() else "(什么都没收到)")
print("---- 判定 ----")
if "动画出错" in txt:
    print("FAIL 动画播放时抛异常")
elif "动画 " in txt:
    print("OK   板子收到并开始播放")
else:
    print("??   没看到动画日志")
