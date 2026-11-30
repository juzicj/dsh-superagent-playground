# netw.py —— WiFi 和 HTTP 的小封装

import time
import network

try:
    import urequests as requests
except ImportError:
    import requests


def connect(ssid, pwd, tries=20, on_tick=None):
    """连 WiFi，返回 (ok, ip)。on_tick 每 0.5 秒回调一次，可以用来刷屏。"""
    w = network.WLAN(network.STA_IF)
    w.active(True)
    if w.isconnected():
        return True, w.ifconfig()[0]
    try:
        w.disconnect()
    except Exception:
        pass
    print("连 WiFi:", ssid)
    try:
        w.connect(ssid, pwd)
    except Exception as e:
        print("connect 异常:", e)
        return False, ""
    for i in range(tries * 2):
        if w.isconnected():
            ip = w.ifconfig()[0]
            print("已连接:", ip)
            return True, ip
        if on_tick:
            on_tick(i)
        time.sleep(0.5)
    print("WiFi 连不上, status=", w.status())
    return False, ""


def post_json(url, obj, timeout=6):
    """POST 一个 JSON，返回 (ok, 结果或错误)"""
    try:
        r = requests.post(url, json=obj, timeout=timeout)
        code = r.status_code
        r.close()
        return code == 200, code
    except Exception as e:
        return False, str(e)[:20]


def get_text(url, timeout=6):
    try:
        r = requests.get(url, timeout=timeout)
        t = r.text
        r.close()
        return t
    except Exception:
        return None


def get_json(url, timeout=4):
    """拉一个 JSON，失败返回 None"""
    try:
        r = requests.get(url, timeout=timeout)
        t = r.text
        r.close()
        import json
        return json.loads(t)
    except Exception:
        return None


# ── 自动发现电脑地址（2026-11-23）──
#
# 电脑 IP 会随热点变（换热点后网段会变）。
# 写死在 config.HOST 里，一变就得改代码重烧两次。
#
# 这里用 UDP 广播找 tools/panel.mjs（它监听 15511）：
#   设备喊 "DAFEIYU?"  →  电脑回一包  →  设备拿**回复包的源地址**当电脑 IP。
# 源地址是对方网络栈自己挑的，天然就是那张能通到电脑的网卡，不用猜。
# 另外 panel 每 20 秒主动播一声 "DAFEIYU!"，万一防火墙挡了入站，靠听这个也能学到。
DISCO_PORT = 15511
DISCO_ASK = b"DAFEIYU?"
DISCO_HERE = b"DAFEIYU!"


def _broadcast_addrs():
    """除了 255.255.255.255，再补一个本网段的定向广播（有些热点不放行全局广播）"""
    out = ["255.255.255.255"]
    try:
        w = network.WLAN(network.STA_IF)
        ip, mask, _gw, _dns = w.ifconfig()
        ipb = [int(x) for x in ip.split(".")]
        mb = [int(x) for x in mask.split(".")]
        bb = [ipb[i] | (255 - mb[i]) for i in range(4)]
        out.append(".".join(str(b) for b in bb))
    except Exception:
        pass
    return out


def _plausible(ip):
    if not ip or len(ip.split(".")) != 4:
        return False
    if ip.startswith("169.254.") or ip.startswith("0."):
        return False
    try:
        n = [int(x) for x in ip.split(".")]
    except Exception:
        return False
    if n[0] == 100 and 64 <= n[1] <= 127:      # Tailscale / CGNAT，家庭网里用不上
        return False
    return True


def _rank(ip):
    if ip.startswith("192.168."):
        return 0
    if ip.startswith("10."):
        return 1
    if ip.startswith("172."):
        return 2
    return 3


def _probe(ip, http_port, timeout=2):
    """真去敲一下 /health。敲得通才算数——光凭回包源地址不可靠（这台电脑网卡太多）"""
    try:
        import urequests as rq
    except ImportError:
        import requests as rq
    try:
        r = rq.get("http://%s:%d/health" % (ip, http_port), timeout=timeout)
        ok = r.status_code == 200
        r.close()
        return ok
    except Exception:
        return False


def discover(udp_port=DISCO_PORT, http_port=15510, tries=2, wait_ms=700):
    """广播找电脑，返回**探活通过**的 IP；找不到返回 None（开机时用，不抛异常）"""
    import socket
    cands = []
    s = None
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        s.settimeout(wait_ms / 1000.0)
        for _ in range(tries):
            for addr in _broadcast_addrs():
                try:
                    s.sendto(DISCO_ASK, (addr, udp_port))
                except Exception:
                    pass
            try:
                data, src = s.recvfrom(96)
                if data.startswith(DISCO_HERE):
                    parts = data.decode().split()
                    if len(parts) >= 3 and parts[2] != "-":
                        for ip in parts[2].split(","):
                            if _plausible(ip):
                                cands.append(ip)
                    if _plausible(src[0]):
                        cands.append(src[0])      # 源地址兜底
            except Exception:
                pass
    except Exception as e:
        print("发现失败:", e)
    finally:
        if s is not None:
            try:
                s.close()
            except Exception:
                pass

    seen = []
    for ip in sorted(cands, key=_rank):
        if ip not in seen:
            seen.append(ip)
    for ip in seen:
        if _probe(ip, http_port):
            return ip
    return seen[0] if seen else None


def open_listener(port=DISCO_PORT):
    """常驻监听 panel 的主动播报。开不起来就返回 None，主程序照跑。"""
    import socket
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("0.0.0.0", port))
        s.setblocking(False)
        return s
    except Exception as e:
        print("发现监听开不起来:", e)
        return None


def hear(sock):
    """非阻塞捞一条播报，返回最可能的电脑 IP（还没探活，主程序自己验）"""
    if sock is None:
        return None
    try:
        data, src = sock.recvfrom(96)
        if not data.startswith(DISCO_HERE):
            return None
        parts = data.decode().split()
        if len(parts) >= 3 and parts[2] != "-":
            for ip in sorted(parts[2].split(","), key=_rank):
                if _plausible(ip):
                    return ip
        if _plausible(src[0]):
            return src[0]
    except Exception:
        pass
    return None