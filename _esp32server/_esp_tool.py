"""esptool 包装：先补齐 HOME/USERPROFILE，再调用 esptool。
沙箱环境里 Path.home() 拿不到家目录，esptool 一导入就崩。
用法：python _esp_tool.py <esptool 参数...>
"""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
os.environ.setdefault("USERPROFILE", os.path.expandvars(r"%SystemDrive%\Users\%USERNAME%"))
os.environ.setdefault("HOME", os.environ["USERPROFILE"])
os.environ.setdefault("APPDATA", os.path.join(os.environ["USERPROFILE"], "AppData", "Roaming"))
os.environ.setdefault("LOCALAPPDATA", os.path.join(os.environ["USERPROFILE"], "AppData", "Local"))

import runpy

if __name__ == "__main__":
    sys.argv = ["esptool"] + sys.argv[1:]
    runpy.run_module("esptool", run_name="__main__", alter_sys=True)
