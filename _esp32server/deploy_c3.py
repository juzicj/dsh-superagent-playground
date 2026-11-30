"""deploy_c3.py —— C3 一键部署（不依赖 mpremote）

用法：
  python deploy_c3.py                 # 自动找端口，传文件，复位看输出
  python deploy_c3.py --port COM10
  python deploy_c3.py --flash         # 先重刷 MicroPython（清空板子）
  python deploy_c3.py --read 15       # 复位后抓 15 秒输出

原理：用 MicroPython 的 raw REPL 协议直接往板子里写文件，
      不调用 mpremote，不依赖它的命令行行为。
"""
import argparse
import os
import sys
import time

import serial
from serial.tools import list_ports

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "firmware", "c3")
BIN = os.path.join(HERE, "firmware", "esp32c3-micropython-1.24.1.bin")
ESP_TOOL = os.path.join(HERE, "_esp_tool.py")
PY = sys.executable


def find_port():
    cands = []
    for p in list_ports.comports():
        d = (p.description or "") + " " + (p.manufacturer or "")
        if "Bluetooth" in d or "蓝牙" in d:
            continue
        cands.append((p.device, d))
    for dev, d in cands:
        if any(k in d.upper() for k in ("USB", "CH340", "CP210", "JTAG", "SERIAL")):
            return dev
    return cands[0][0] if cands else None


def open_port(port, baud=115200, retries=10):
    for i in range(retries):
        try:
            s = serial.Serial(port, baud, timeout=0.2, write_timeout=2)
            time.sleep(0.2)
            return s
        except Exception as e:
            if i == retries - 1:
                raise
            time.sleep(0.5)


def read_until(ser, want, timeout=6.0):
    t0 = time.time()
    buf = b""
    while time.time() - t0 < timeout:
        chunk = ser.read(256)
        if chunk:
            buf += chunk
            if want in buf:
                return buf
    return buf


def enter_raw(ser):
    ser.write(b"\x03\x03")
    time.sleep(0.3)
    ser.reset_input_buffer()
    ser.write(b"\x01")
    r = read_until(ser, b">", 4.0)
    return b"raw REPL" in r


def exec_raw(ser, code, timeout=8.0):
    ser.write(code.encode() + b"\x04")
    r = read_until(ser, b"\x04>", timeout)
    txt = r.decode("utf-8", "replace").replace("\x04", "\n")
    ok = txt.startswith("OK") or "OK\n" in txt[:8]
    if "Traceback" in txt or "Error" in txt:
        ok = False
    return ok, txt


def put_file(ser, name, data, chunk=256, quiet=False):
    ok, txt = exec_raw(ser, "try:\n import os\n os.remove('%s')\nexcept: pass" % name)
    total = len(data)
    for i in range(0, total, chunk):
        part = data[i:i + chunk]
        code = "f=open('%s','ab')\nf.write(bytes.fromhex('%s'))\nf.close()" % (name, part.hex())
        ok, txt = exec_raw(ser, code)
        if not ok:
            return False, txt[-200:]
        if not quiet and total > 8192:
            pct = (i + chunk) * 100 // total
            print("      %3d%%  %d/%d" % (min(pct, 100), min(i + chunk, total), total))
    return True, ""


ANIM_DIR = "/anims"      # 不能叫 /anim：会和 anim.py 撞名（命名空间包吃掉 import）


def rm_board_dir(ser, d):
    exec_raw(ser, "import os\ntry:\n for f in os.listdir('%s'): os.remove('%s/'+f)\nexcept: pass" % (d, d))
    exec_raw(ser, "import os\ntry:\n os.rmdir('%s')\nexcept: pass" % d)


def board_size(ser, path):
    ok, txt = exec_raw(ser, "import os\ntry:\n print('SZ', os.stat('%s')[6])\nexcept: pass" % path)
    for line in txt.replace("OK", "").splitlines():
        line = line.strip()
        if line.startswith("SZ"):
            try:
                return int(line[2:])
            except Exception:
                return -1
    return -1


def migrate_old_anim(ser):
    """早期版本把片段放在 /anim，和 anim.py 撞名，导致 main.py 起不来。
    这里把文件挪到 /anims 再删掉旧目录。"""
    ok, txt = exec_raw(ser, "import os\ntry:\n print('OLD', len(os.listdir('/anim')))\nexcept: print('OLD -1')")
    old = -1
    for line in txt.replace("OK", "").splitlines():
        line = line.strip()
        if line.startswith("OLD"):
            try:
                old = int(line[3:])
            except Exception:
                old = -1
    if old <= 0:
        return
    print("发现旧目录 /anim（%d 个文件），搬到 /anims" % old)
    exec_raw(ser, "import os\ntry:\n os.mkdir('%s')\nexcept: pass" % ANIM_DIR)
    exec_raw(ser, "import os\ntry:\n"
              " for f in os.listdir('/anim'):\n"
              "  try: os.rename('/anim/'+f, '%s/'+f)\n"
              "  except: os.remove('/anim/'+f)\n"
              "except: pass" % ANIM_DIR)
    rm_board_dir(ser, "/anim")


def put_anim(ser, anim_dir, chunk=768):
    """把 _anim_out 里的 .bin 传到板子的 /anims/ 下（大小一样就跳过）"""
    if not anim_dir or not os.path.isdir(anim_dir):
        return True
    bins = sorted(f for f in os.listdir(anim_dir) if f.endswith(".bin"))
    if not bins:
        print("动画目录里没有 .bin，跳过")
        return True

    migrate_old_anim(ser)
    exec_raw(ser, "import os\ntry:\n os.mkdir('%s')\nexcept: pass" % ANIM_DIR)

    ok, txt = exec_raw(ser, "import os\ns=os.statvfs('/')\nprint('FREE', s[0]*s[3]//1024)")
    for line in txt.replace("OK", "").splitlines():
        if line.strip().startswith("FREE"):
            print("板上剩余空间:", line.strip()[5:], "KB")

    print("要传 %d 个动画" % len(bins))
    for fn in bins:
        path = os.path.join(anim_dir, fn)
        with open(path, "rb") as f:
            data = f.read()
        have = board_size(ser, ANIM_DIR + "/" + fn)
        if have == len(data):
            print("  跳过 %s（板上已有，%d 字节）" % (fn, have))
            continue
        print("  ", fn, len(data), "字节")
        ok, err = put_file(ser, ANIM_DIR + "/" + fn, data, chunk=chunk, quiet=True)
        print("  %s %s" % ("OK  " if ok else "FAIL", fn))
        if not ok:
            print(err)
            return False
    return True


def soft_reset_and_read(ser, secs):
    ser.write(b"\x02")          # 退出 raw REPL
    time.sleep(0.2)
    ser.write(b"\x03")
    time.sleep(0.3)
    ser.reset_input_buffer()
    ser.write(b"\x04")          # 软复位
    t0 = time.time()
    buf = b""
    while time.time() - t0 < secs:
        c = ser.read(256)
        if c:
            buf += c
    return buf.decode("utf-8", "replace")


def do_flash(port):
    print("刷固件（会清空板子）...")
    rc = os.system('"%s" "%s" --port %s erase-flash >nul 2>&1' % (PY, ESP_TOOL, port))
    if rc != 0:
        print("擦除失败 rc=%d" % rc)
        return False
    rc = os.system('"%s" "%s" --port %s --baud 460800 write-flash -z 0 "%s" >nul 2>&1'
                   % (PY, ESP_TOOL, port, BIN))
    if rc != 0:
        print("写入失败 rc=%d" % rc)
        return False
    print("固件写入完成")
    time.sleep(4)
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", default="")
    ap.add_argument("--flash", action="store_true")
    ap.add_argument("--read", type=int, default=10)
    ap.add_argument("--anim", default=os.path.join(HERE, "_anim_out"),
                    help="动画 .bin 目录，默认 _anim_out；传空串跳过")
    ap.add_argument("--no-anim", action="store_true")
    a = ap.parse_args()

    port = a.port or find_port()
    if not port:
        print("找不到串口，插上板子或用 --port COMx 指定")
        return 1
    print("端口:", port)

    if a.flash:
        if not do_flash(port):
            return 1
        time.sleep(2)

    if not os.path.isdir(SRC):
        print("找不到目录:", SRC)
        return 1
    files = sorted(f for f in os.listdir(SRC) if f.endswith(".py"))
    print("要传 %d 个文件" % len(files))

    ser = open_port(port)
    try:
        if not enter_raw(ser):
            print("进不了 raw REPL，板子可能没跑 MicroPython")
            return 1
        for fn in files:
            with open(os.path.join(SRC, fn), "rb") as f:
                data = f.read()
            have = board_size(ser, fn)
            if have == len(data):
                print("  跳过 %s（一模一样）" % fn)
                continue
            ok, err = put_file(ser, fn, data)
            print("  %s %s" % ("OK  " if ok else "FAIL", fn))
            if not ok:
                print(err)
                return 1

        ok, txt = exec_raw(ser, "import os\nprint([f[0] for f in os.listdir()])")
        print("板上文件:", txt.replace("OK", "").strip())

        if not a.no_anim:
            if not put_anim(ser, a.anim):
                return 1

        ok, txt = exec_raw(ser, "import os\nprint([f[0] for f in os.listdir()])")
        print("板上文件:", txt.replace("OK", "").strip())

        print("复位并抓取 %ds 输出..." % a.read)
        print(soft_reset_and_read(ser, a.read))
    finally:
        try:
            ser.close()
        except Exception:
            pass
    print("完成")
    return 0


if __name__ == "__main__":
    sys.exit(main())
