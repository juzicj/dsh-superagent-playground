# -*- coding: utf-8 -*-
"""列出板子根目录的文件名和大小。"""
import sys

import deploy_c3 as d

ser = d.open_port("COM10")
try:
    if not d.enter_raw(ser):
        print("进不了 raw REPL")
        sys.exit(1)
    ok, txt = d.exec_raw(ser, "import os\nprint('LS', [(f, os.stat(f)[6]) for f in os.listdir()])", timeout=10)
    print(txt.replace("OK", "").strip())
    ok, txt = d.exec_raw(ser, "import os\nprint('AD', [(f, os.stat('/anims/'+f)[6]) for f in os.listdir('/anims')])", timeout=10)
    print(txt.replace("OK", "").strip())
finally:
    try:
        ser.close()
    except Exception:
        pass
