# -*- coding: utf-8 -*-
"""把板子上的某个文件读回来，和本地同名文件比一比。
用法: python _c3_readback.py config.py
"""
import base64
import os
import sys

import deploy_c3 as d

fn = sys.argv[1] if len(sys.argv) > 1 else "config.py"
local = os.path.join(d.SRC, fn)

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    ok, txt = d.exec_raw(
        ser,
        "import binascii\nprint('B64', binascii.b2a_base64(open('%s','rb').read()).decode())" % fn,
        timeout=15,
    )
finally:
    try:
        ser.write(b"\x02")
        ser.close()
    except Exception:
        pass

raw = ""
for line in txt.replace("OK", "").splitlines():
    line = line.strip()
    if line.startswith("B64"):
        raw += line[3:].strip()
        break

if not raw:
    print("没读到内容，原始输出：")
    print(txt[:800])
    sys.exit(1)

data = base64.b64decode(raw)
with open(local, "rb") as f:
    mine = f.read()

print("板上 %d 字节 / 本地 %d 字节" % (len(data), len(mine)))
print("一致" if data == mine else "不一致")
if data != mine:
    for i in range(min(len(data), len(mine))):
        if data[i] != mine[i]:
            print("首个不同字节 offset=%d  板上=%r  本地=%r" % (i, data[i:i + 12], mine[i:i + 12]))
            break
