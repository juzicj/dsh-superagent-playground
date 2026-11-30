# main.py —— C3 副屏终端
# 依赖：config.py / ui.py / netw.py / oled_p.py / face.py / pixel.py
#
# 按键：短按 = 叫她 / 双击 = 摸头 / 长按 = 翻页
# 屏幕：FACE 页常驻，它会自己东张西望、打哈欠、按作息变困

import time
import machine
from machine import Pin, SoftI2C

try:
    import urandom as _rnd
except ImportError:
    import random as _rnd

import config
import netw
import face
import sensors
import anim
from ui import Screen

# ---------------- 硬件 ----------------
led = Pin(config.LED_PIN, Pin.OUT)
led.off()

i2c = None
try:
    i2c = SoftI2C(scl=Pin(config.SCL_PIN), sda=Pin(config.SDA_PIN),
                  freq=getattr(config, "I2C_FREQ", 20000))
except Exception as e:
    print("I2C 初始化失败:", e)

screen = Screen(i2c, config)
screen.page("DAFEIYU", ["booting...", "wifi..."])

# 全屏动画（Focus Bot 的 60 帧片段，见 anim.py）。缺目录就是空表，不影响别的
# 目录叫 /anims 不叫 /anim：后者会和 anim.py 撞名，import 到的是空包
anim.load("/anims")

btn = Pin(config.BTN_PIN, Pin.IN, Pin.PULL_UP)
st = {"t0": 0, "dur": 0}


def on_edge(p):
    now = time.ticks_ms()
    if p.value() == 0:
        st["t0"] = now
    elif st["t0"]:
        st["dur"] = time.ticks_diff(now, st["t0"])
        st["t0"] = 0


btn.irq(trigger=Pin.IRQ_FALLING | Pin.IRQ_RISING, handler=on_edge)

# ---------------- 后加的外设（没接的自动跳过）----------------
sen = sensors.Env(config)      # DHT22 温湿度
pir = sensors.Pir(config)      # HC-SR501 有人靠近
strip = sensors.Strip(config)  # WS2812B 灯带，跟着情绪变色

# ---------------- 网络 ----------------
ip = ""
ok, ip = netw.connect(config.WIFI_SSID, config.WIFI_PASS)

# 电脑 IP 会变（热点一换就变）。先按 config.HOST 试一下，不通就 UDP 广播找 panel。
# 找到了就用新地址重算全部 URL，不用改代码重烧。
disc_sock = None
net_fail = 0
if ok:
    if not netw.get_json(config.HEALTH_URL, timeout=2):
        found = netw.discover(http_port=config.PANEL_PORT)
        if found:
            config.use_host(found)
            print("自动发现电脑:", found)
        else:
            print("没找到电脑，先按", config.HOST, "试")
    disc_sock = netw.open_listener()

# ------------- 对时：先 NTP，失败就用电脑的时间 -------------
tz_offset = 8 * 3600
time_synced = False


def sync_time():
    global tz_offset, time_synced
    try:
        import ntptime
        ntptime.settime()
        tz_offset = 8 * 3600
        time_synced = True
        print("NTP 同步成功")
        return True
    except Exception as e:
        print("NTP 失败:", e)
    t = netw.get_json(config.TIME_URL, timeout=4)
    if t and t.get("ok"):
        try:
            machine.RTC().datetime((t["y"], t["mo"], t["day"], 0,
                                    t["h"], t["mi"], t["s"], 0))
            tz_offset = 0
            time_synced = True
            print("用电脑时间同步")
            return True
        except Exception as e:
            print("设 RTC 失败:", e)
    return False


sync_time()

# ---------------- 状态 ----------------
count = 0
boot_ms = time.ticks_ms()
last_user = boot_ms        # 从开机算起，不然前 2 分钟不会睡
last_draw = 0
last_event = "-"

mood = "neutral"
mood_age = -1
mood_text = ""                   # 她最近说的那句话（底栏滚动字幕用）
last_mood_poll = 0

stats = {"today": -1}
last_stats_poll = 0

wx = {"temp": None, "code": ""}
last_wx_poll = 0

sys = {"cpu": -1, "mem": -1, "uptime": -1, "net": -1}
last_sys_poll = 0

svcs = {}
last_health_poll = 0
health_ok = 0

pat_until = 0                     # 摸头效果持续到什么时候
pats = 0                         # 摸头次数
see_until = 0                    # 有人走近 → 惊讶表情持续到什么时候
glow_until = 0                   # 有人走近 → 灯带亮到什么时候（之后 2 秒渐暗）
led_force = None                 # 语音命令强制灯色：None=自动，"off"=关，(r,g,b)=指定色
last_cmd_poll = 0
last_env_post = 0                # 上次把温湿度报给电脑的时间
presence_ms = 0                  # 今天他总共在她面前待了多久（毫秒）
arrive_at = 0                    # 这一次是什么时候来的（0 = 现在没人）
sleeping = False
sleep_since = 0
panel_off = False
last_contrast = -1

# 小动作
ACTIONS = ("look_left", "look_right", "look_left", "look_right",
           "yawn", "stretch", "scratch", "nod")
action = None
action_until = 0
next_action = 0

# 全屏动画（2026-11-23）：占满整块屏播一段，播完自动回到常规界面
ANIM_NAME = None
ANIM_I = 0
ANIM_UNTIL = 0
ANIM_NEXT = 0
ANIM_MS = 100          # 帧间隔，片源是 10fps


def play_anim(name, ms=2500):
    """播一段全屏动画。没这个片段就返回 False，安静地不播"""
    global ANIM_NAME, ANIM_I, ANIM_UNTIL, ANIM_NEXT
    if not anim.has(name):
        return False
    ANIM_NAME = name
    ANIM_I = 0
    ANIM_NEXT = 0
    ANIM_UNTIL = time.ticks_add(time.ticks_ms(), ms)
    print("动画", name, ms)
    return True


# 天气代码 → 短标签（wttr.in 的 weatherCode）
WX_LABEL = {
    "113": "SUN", "116": "PCLOUD", "119": "CLOUD", "122": "CLOUD",
    "143": "FOG", "248": "FOG", "260": "FOG",
    "200": "STORM", "386": "STORM", "389": "STORM", "392": "STORM", "395": "STORM",
}


def wx_text():
    if wx["temp"] is None:
        return "WX ?"
    code = wx["code"]
    label = WX_LABEL.get(code)
    if label is None:
        if code[:1] in ("1", "2"):
            label = "RAIN"
        elif code[:2] in ("32", "33", "34", "35", "36", "37"):
            label = "SNOW"
        else:
            label = "WX"
    return "{}C {}".format(wx["temp"], label)


def clock_text():
    try:
        t = time.localtime(time.time() + tz_offset)
        return "{:02d}:{:02d}:{:02d}".format(t[3], t[4], t[5])
    except Exception:
        return "t+{}s".format(time.ticks_diff(time.ticks_ms(), boot_ms) // 1000)


def poll_mood():
    global mood, mood_age, mood_text
    d = netw.get_json(config.STATUS_URL, timeout=2)
    if d and d.get("emotion"):
        mood = d["emotion"]
        mood_age = d.get("age", -1)
        # 2026-11-23：把她说的话也取回来，底栏当字幕滚
        text = d.get("text") or ""
        if text:
            mood_text = " ".join(str(text).split())[-70:]
        # 诊断：只在"她正在说话"的窗口里打，平时不刷屏
        if 0 <= mood_age < 6:
            print("POLL age=%s len=%d" % (mood_age, len(mood_text)))
        return True
    return False


def head_pat():
    """双击 = 摸头，她会开心 3 秒"""
    global pat_until, pats, action, action_until
    pat_until = time.ticks_add(time.ticks_ms(), 3000)
    pats += 1
    # 被摸了，先抬眼看你
    action = "look_left" if _rnd.randint(0, 1) else "look_right"
    action_until = time.ticks_add(time.ticks_ms(), 800)
    play_anim("love", 1500)
    print("摸摸头 x", pats)


def poke():
    """按键了，她抬眼看一下"""
    global action, action_until
    action = "nod"
    action_until = time.ticks_add(time.ticks_ms(), 1200)
    # 按一下就来一段整屏的，手里有个能随时验证动画没坏的开关
    play_anim("happy", 2000)


def effective_mood(now):
    """她刚说过话就用真实情绪；隔久了就按作息给一个"""
    if pat_until and time.ticks_diff(pat_until, now) > 0:
        return "loving"
    # 2026-11-22：人体感应到人 → 抬头笑一下。原来用 surprised（圆眼环+大O嘴），
    # 在这块 128x64 单色屏上画出来像个怪物，换成 happy 干净得多。
    if see_until and time.ticks_diff(see_until, now) > 0:
        return "happy"
    if 0 <= mood_age < 60:
        return mood
    try:
        h = time.localtime(time.time() + tz_offset)[3]
    except Exception:
        return "neutral"
    if h >= 23 or h < 6:
        return "sleepy"
    if 6 <= h < 9:
        return "happy"
    return "neutral"


def is_sleeping(now):
    """深夜 + 长时间没人理 + 她也没说话 → 睡"""
    try:
        h = time.localtime(time.time() + tz_offset)[3]
    except Exception:
        return False
    if not (0 <= h < 7):
        return False
    if time.ticks_diff(now, last_user) < 90000:
        return False
    if 0 <= mood_age < 120:
        return False
    return True


def set_panel(on):
    """醒着：亮 + 开屏；睡着：先压暗，过一会儿真熄屏"""
    global last_contrast, panel_off
    try:
        if not (screen.ok and screen.dev is not None):
            return
        if on:
            if panel_off:
                screen.dev.display_on()
                panel_off = False
                print("息屏 -> 亮")
            if last_contrast != 0xCF:
                last_contrast = 0xCF
                screen.dev.contrast(0xCF)
        else:
            if last_contrast != 0x1A:
                last_contrast = 0x1A
                screen.dev.contrast(0x1A)
    except Exception:
        pass


def tick_idle(now):
    """自己的小动作：隔几秒来一下"""
    global action, action_until, next_action
    if action and time.ticks_diff(now, action_until) > 0:
        action = None
    if action is None and time.ticks_diff(now, next_action) > 0:
        next_action = time.ticks_add(now, _rnd.randint(4000, 12000))
        action = ACTIONS[_rnd.randint(0, len(ACTIONS) - 1)]
        action_until = time.ticks_add(now, _rnd.randint(900, 2200))


def do_send(event, bump=True):
    """往 15510 发一个事件。bump=False 时不算按键数（比如人体感应触发）。"""
    global count, last_event
    if bump:
        count += 1
    ok2, res = netw.post_json(config.SERVER + "/button", {"btn": 1, "event": event})
    last_event = "{} {}".format(event, res)
    print("按键:", event, "->", res)
    led.on()
    time.sleep_ms(60)
    led.off()


# ---------------- 主循环 ----------------
frame = 0
page = getattr(config, "START_PAGE", 1)
last_auto = 0
pending_single = 0
last_ntp_retry = 0
PAGES_TOTAL = 7

while True:
    if st["dur"]:
        held = st["dur"]
        st["dur"] = 0
        print("松手 dur=%dms" % held)
        last_user = time.ticks_ms()
        last_draw = 0
        poke()
        if held > config.LONG_PRESS_MS:
            page = (page + 1) % PAGES_TOTAL
            last_auto = time.ticks_ms()   # 手翻过的页，也让它停满自己的时长
            pending_single = 0
        else:
            if pending_single and time.ticks_diff(time.ticks_ms(), pending_single) < 900:
                pending_single = 0
                head_pat()                      # 双击 = 摸头
            else:
                pending_single = time.ticks_ms()

    now = time.ticks_ms()

    # panel 每 20 秒主动播一声自己的地址。听到就学过来——
    # 这条路是给"Windows 防火墙挡住入站 UDP"准备的，出站默认放行，一定能听见。
    # 学到地址后先敲一下 /health 再换，别被多网卡骗了。
    who = netw.hear(disc_sock)
    if who and who != config.HOST:
        if netw.get_json("http://%s:%d/health" % (who, config.PANEL_PORT), timeout=2):
            config.use_host(who)
            print("听到电脑播报，换到", who)

    if pending_single and time.ticks_diff(now, pending_single) > 900:
        pending_single = 0
        do_send("short")                        # 单击 = 叫她

    # 自己的小动作
    tick_idle(now)

    # 温湿度：5 秒一次，接没接都能跑
    sen.poll(now)

    # 每 60 秒把温湿度报给电脑（桥会读它，她 QQ 上就知道屋里几度）
    if sen.temp is not None and time.ticks_diff(now, last_env_post) > 60000:
        last_env_post = now
        netw.post_json(config.ENV_URL, {"t": round(sen.temp, 1), "h": int(sen.hum or 0)})

    # 语音端的命令信箱（开灯/关灯/换色），每秒取一次
    if time.ticks_diff(now, last_cmd_poll) > 1000:
        last_cmd_poll = now
        c = netw.get_json(config.CMD_URL, timeout=2)
        if c and c.get("cmd"):
            cmd = str(c["cmd"])
            print("命令:", cmd)
            if cmd == "led:off":
                led_force = "off"
            elif cmd == "led:on":
                led_force = None
            elif cmd.startswith("anim:"):
                # 电脑/语音那头可以点名播一段：anim:happy / anim:love / anim:sleepy
                nm = cmd.split(":", 1)[1]
                ms = 2500
                if "/" in nm:
                    nm, _, tail = nm.partition("/")
                    try:
                        ms = int(tail) * 1000
                    except Exception:
                        pass
                play_anim(nm, ms)
            elif cmd.startswith("led:color:"):
                try:
                    p = cmd.split(":")[2].split(",")
                    led_force = (int(p[0]), int(p[1]), int(p[2]))
                except Exception as e:
                    print("命令解析失败:", e)

    # 有人走近 → 表情每次都反应；发 QQ 才限频（2 分钟一次）
    if pir.poll(now):
        print("有人靠近，第 %d 次" % pir.count)
        see_until = time.ticks_add(now, 4000)     # 笑容 4 秒
        glow_until = time.ticks_add(now, 5000)    # 灯亮 5 秒，之后 2 秒渐暗
        action = "look_right"                     # 转头看过去
        action_until = time.ticks_add(now, 1500)
        arrive_at = now                           # 记下这次来的时间
        play_anim("happy", 2500)                  # 整屏笑一下
        if pir.can_report(now):
            do_send("approach", bump=False)

    # 人走了 → 把这一段"待在一起"的时间累加进去
    if pir.gone():
        if arrive_at:
            presence_ms += time.ticks_diff(now, arrive_at)
            arrive_at = 0
        print("人走了，累计在面前 %d 秒" % (presence_ms // 1000))

    # 每 2 秒问她一次情绪
    if time.ticks_diff(now, last_mood_poll) > 2000:
        last_mood_poll = now
        poll_mood()

    # 每 3 秒拉电脑状态（顺便测延迟）
    if time.ticks_diff(now, last_sys_poll) > 3000:
        last_sys_poll = now
        t0 = time.ticks_ms()
        d = netw.get_json(config.SYS_URL, timeout=2)
        if d:
            sys["cpu"] = d.get("cpu", -1)
            sys["mem"] = d.get("mem", -1)
            sys["uptime"] = d.get("uptime", -1)
            sys["net"] = time.ticks_diff(time.ticks_ms(), t0)

    # 每 5 秒拉服务健康。顺便当"电脑还在不在"的探针：
    # 连着 3 次拉不到（约 15 秒）就重新广播找一次，IP 变了也能自己接上。
    if time.ticks_diff(now, last_health_poll) > 5000:
        last_health_poll = now
        h = netw.get_json(config.HEALTH_URL, timeout=3)
        if h and h.get("services"):
            net_fail = 0
            svcs = h["services"]
            health_ok = 0
            for v in svcs.values():
                if v:
                    health_ok += 1
        else:
            net_fail += 1
            if net_fail >= 3:
                net_fail = 0
                found = netw.discover(http_port=config.PANEL_PORT, tries=2, wait_ms=600)
                if found and found != config.HOST:
                    config.use_host(found)
                    print("电脑地址变了，换到", found)

    # 每 10 分钟拉一次天气
    if time.ticks_diff(now, last_wx_poll) > 600000:
        last_wx_poll = now
        w = netw.get_json(config.WEATHER_URL, timeout=5)
        if w and w.get("ok"):
            wx["temp"] = w.get("temp")
            wx["code"] = str(w.get("code", ""))

    # 每 30 秒拉今日对话数
    if time.ticks_diff(now, last_stats_poll) > 30000:
        last_stats_poll = now
        s = netw.get_json(config.STATS_URL, timeout=2)
        if s:
            stats["today"] = s.get("today", -1)

    # 时间没对上就每分钟重试
    if not time_synced and time.ticks_diff(now, last_ntp_retry) > 60000:
        last_ntp_retry = now
        sync_time()

    # 自动轮播：安静够久就自己一页页翻，每页停留时间可以逐页指定
    # （2026-11-23：原来只有固定 8 秒、且默认关。现在默认开，大脸和时钟给长一点）
    if (getattr(config, "AUTO_ROTATE", False) and not sleeping
            and not (ANIM_UNTIL and time.ticks_diff(ANIM_UNTIL, now) > 0)
            and time.ticks_diff(now, last_user) > getattr(config, "ROTATE_IDLE_MS", 15000)):
        dwell = getattr(config, "ROTATE_DWELL", {}).get(page,
                                                        getattr(config, "ROTATE_MS", 6000))
        if time.ticks_diff(now, last_auto) > dwell:
            last_auto = now
            page = (page + 1) % PAGES_TOTAL
            print("轮播 ->", face.PAGES[page])

    # 全屏动画：自己按 10fps 走，不等 250ms 那道闸
    # 播放期间每轮都把 last_draw 顶到今天，常规界面就不会跟它抢屏
    if ANIM_UNTIL and time.ticks_diff(ANIM_UNTIL, now) > 0:
        if time.ticks_diff(now, ANIM_NEXT) >= 0:
            ANIM_NEXT = time.ticks_add(now, ANIM_MS)
            try:
                anim.CLIPS[ANIM_NAME].read(ANIM_I, screen.dev.buf)
                screen.dev.show()
                ANIM_I += 1
            except Exception as e:
                print("动画出错:", e)
                ANIM_UNTIL = 0
        last_draw = now

    if time.ticks_diff(now, last_draw) > 250:
        last_draw = now
        frame += 1

        talking = 0 <= mood_age < 6
        talk = (frame % 4 + 1) if talking else 0

        sleeping = is_sleeping(now)
        if sleeping and not sleep_since:
            sleep_since = now
            play_anim("sleepy", 3000)      # 睡着前打一段哈欠
            print("进入睡眠（先变暗，6 秒后熄屏）")
        elif not sleeping and sleep_since:
            sleep_since = 0
            print("醒来")

        set_panel(not sleeping)
        # 睡着 6 秒后真熄屏
        if sleeping and sleep_since and not panel_off:
            if time.ticks_diff(now, sleep_since) > 6000:
                try:
                    screen.dev.display_off()
                    panel_off = True
                    print("已熄屏")
                except Exception as e:
                    print("熄屏失败:", e)

        if sleeping:
            blink = True
            disp_mood = "sleepy"
            action = None
        else:
            blink = (frame % 24 == 0)
            disp_mood = effective_mood(now)

        if sleeping:
            status = "SLEEP"
        elif pat_until and time.ticks_diff(pat_until, now) > 0:
            status = "PAT"
        elif talking:
            status = "TALK"
        elif not time_synced:
            status = "NOSYNC"
        else:
            status = "READY"

        ct = clock_text()
        top_left = status
        if page == 1:
            # 大脸页：温湿度顶上顶栏，有没有人看底栏那个小方框
            top_left = sen.short()
            lines = ["1" if pir.near else "0"]
        elif page == 2:
            lines = [
                "IP " + (ip if ip else "none"),
                wx_text(),
                "KEY {} PAT {}".format(count, pats),
                "TODAY " + (str(stats["today"]) if stats["today"] >= 0 else "?"),
            ]
        elif page == 3:
            lines = [
                "CPU {}%".format(sys["cpu"] if sys["cpu"] >= 0 else "?"),
                "MEM {}%".format(sys["mem"] if sys["mem"] >= 0 else "?"),
                "NET {}ms".format(sys["net"] if sys["net"] >= 0 else "?"),
                "UP {}h".format(sys["uptime"] // 60 if sys["uptime"] >= 0 else "?"),
            ]
        elif page == 4:
            def mk(p1, p2):
                return "{}{} {}{}".format(
                    p1, "+" if svcs.get(str(p1)) else "-",
                    p2, "+" if svcs.get(str(p2)) else "-")
            lines = [
                mk(8989, 8990),
                mk(15500, 15510),
                mk(10097, 10098),
                "OK {}/6".format(health_ok),
            ]
        elif page == 5:
            # 今天来过几次、在面前待了多久（人还在的话把这一段也算上）
            here = presence_ms
            if arrive_at:
                here += time.ticks_diff(now, arrive_at)
            lines = [
                sen.text(),
                pir.status(),
                "SEEN {}x {}m".format(pir.count, here // 60000),
                # 诊断：A=从代理拿到的 age，拿不到就是 -1
                "A {} {}".format(mood_age, (mood or "-")[:6]),
            ]
        elif page == 6:
            # 时钟页：大钟由 face 用七段式画，顶栏的 clock 位置改放日期
            lines = []
        else:
            lines = []

        # 她正在说话（6 秒内）就把那句话交给底栏当字幕
        # 30 秒内都算"刚说过"（原来 6 秒，太窄，人还没看清就没了）
        sub = mood_text if (0 <= mood_age < 30 and mood_text) else None

        # 时钟页：顶栏显示日期，中间用大数字显示时间
        clock_show = ct[0:5]
        big = None
        if page == 6:
            big = ct[0:5]
            try:
                t6 = time.localtime(time.time() + tz_offset)
                clock_show = "{:02d}-{:02d}".format(t6[1], t6[2])
            except Exception:
                clock_show = "--/--"

        face.render(screen, disp_mood, page=page, blink=blink, talk=talk,
                    frame=frame, status=top_left, clock=clock_show,
                    info=lines, action=action, subtitle=sub, big=big)

        # 灯带：直接看"此刻有没有人"（不看边沿）。人在就橙，人走就暗。
        # 2026-11-22：原来靠上升沿触发，可模块输出一直挂着高电平时就没有边沿，
        # 人站在跟前灯也一直是待机色。读电平最稳。
        if led_force == "off":
            strip.off()
        elif isinstance(led_force, tuple):
            strip.solid(led_force)
        elif pir.level():
            strip.paint("happy", 1.0)
        else:
            strip.paint(disp_mood, 0.22)

    time.sleep_ms(20)
