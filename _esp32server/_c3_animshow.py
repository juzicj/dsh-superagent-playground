# -*- coding: utf-8 -*-
"""按顺序点播三段动画，给眼睛看的。
用法: python _c3_animshow.py
"""
import json
import time
import urllib.request

URL = "http://127.0.0.1:15510/cmd"
SEQ = [("happy", 6), ("love", 6), ("sleepy", 6)]


def post(cmd):
    body = json.dumps({"cmd": cmd}).encode()
    req = urllib.request.Request(URL, data=body,
                                headers={"Content-Type": "application/json"},
                                method="POST")
    r = urllib.request.urlopen(req, timeout=5)
    return r.read().decode()


for name, sec in SEQ:
    print(">>> %-7s %d 秒   排队: %s" % (name, sec, post("anim:%s/%d" % (name, sec))))
    # 板子每秒轮询一次，等它取走再等播完
    time.sleep(sec + 1.5)

print("三段播完")
