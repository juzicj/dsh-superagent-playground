# config.py —— C3 的全部配置，改这里就行
# 上传到板子根目录

# ---- WiFi ----
WIFI_SSID = "YOUR_WIFI_SSID"
WIFI_PASS = "YOUR_WIFI_PASSWORD"

# ---- 服务端 ----
# 电脑的 IP 会随热点变（换热点后网段会变）。
# 下面这个 HOST 只是**兜底**：开机先按它试，连不上就 UDP 广播问 tools/panel.mjs，
# 拿到地址后调 use_host() 把全部 URL 一起重算。
# 所以以后换网、换热点、电脑重启后换了 IP，都不必再改代码重烧。
HOST = "YOUR_PC_LAN_IP"   # 兜底地址（手机热点「YOUR_WIFI_SSID」以前用的）
PANEL_PORT = 15510         # tools/panel.mjs 面板服务
PROXY_PORT = 8989          # 表情代理（情绪 /status 走它）

SERVER = ""
WEATHER_URL = ""
TIME_URL = ""
STATS_URL = ""
HEALTH_URL = ""
SYS_URL = ""
STATUS_URL = ""
CMD_URL = ""
ENV_URL = ""


def use_host(ip):
    """运行时换电脑地址：所有 URL 一起重算。
    开机自动发现到新 IP、运行中检测到连不上，都会调这里。"""
    global HOST, SERVER, WEATHER_URL, TIME_URL, STATS_URL
    global HEALTH_URL, SYS_URL, STATUS_URL, CMD_URL, ENV_URL
    HOST = ip
    SERVER = "http://%s:%d" % (HOST, PANEL_PORT)
    WEATHER_URL = SERVER + "/weather"   # 天气（来自 wttr.in）
    TIME_URL = SERVER + "/time"         # NTP 被墙时的兜底时间
    STATS_URL = SERVER + "/stats"       # 今日对话条数
    HEALTH_URL = SERVER + "/health"     # 六个服务的存活状态
    SYS_URL = SERVER + "/sys"           # 电脑状态（CPU/内存）
    CMD_URL = SERVER + "/cmd"           # 语音端的命令信箱（开灯/关灯/换色/播动画）
    ENV_URL = SERVER + "/env"           # 温湿度上报（桥会读它）
    STATUS_URL = "http://%s:%d/status" % (HOST, PROXY_PORT)   # 她的情绪


use_host(HOST)

# ---- 屏幕 ----
# SCREEN 决定 main.py 用哪块屏：
#   "i2c"     = 原来那块 1.3 寸 I2C 屏（GPIO4/5）
#   "spi1309" = 新买的 1.51 寸透明屏（SSD1309，7 针 SPI）
# 透明屏起不来会自动退回 i2c，所以选错也不会黑屏。
SCREEN = "spi1309"

SDA_PIN = 4
SCL_PIN = 5
OLED_ADDR = 0x3C
I2C_FREQ = 200000   # 页寻址模式下 100k 可用；线短的话可以再高
                    # 2026-11-23：为了全屏动画提到 200k。实测（SoftI2C 驱动这块 1.3 寸屏）
                    #   100k → 整屏刷 132ms = 7.5fps（比源片 10fps 慢）
                    #   200k → 65ms  = 15.4fps（够了，源片 10fps 能按原速走）
                    #   400k → 42ms  = 23.8fps（更快，但线一长就容易花屏，留作后手）
                    # 花屏/闪断就改回 100000。
OLED_W = 128
OLED_H = 64

# 透明屏的 5 根信号线（按屏丝印从上到下的顺序是 GND VDD SDA SCL D/C RES CS）
TFT_SCK = 0      # 屏的 SCL
TFT_MOSI = 1     # 屏的 SDA
TFT_CS = 3
TFT_DC = 20      # 屏的 D/C
TFT_RES = 21     # 屏的 RES
TFT_BAUD = 4000000

# ---- 按键 / 灯 ----
BTN_PIN = 9      # BOOT 键
LED_PIN = 8      # 板载小灯
LONG_PRESS_MS = 800

# ---- 后加的传感器（2026-11-22）----
# 接哪个填哪个，没接的写 None。接错了不会崩，sensors.py 会打印一行然后跳过。
DHT_PIN = 6              # DHT22 数据脚（3.3V 供电）
PIR_PIN = 7              # HC-SR501 输出脚（模块要 5V，输出 3.3V）
LED_STRIP_PIN = 10       # WS2812B 数据脚（灯带独立 5V，必须共地）
LED_STRIP_COUNT = 30     # 1 米 30 颗
LED_STRIP_LEVEL = 0.40   # 亮度上限：橙色只吃 RG 两通道，30 颗约 260mA，USB 够用
PIR_COOLDOWN_MS = 120000      # 两次"有人靠近"至少隔 2 分钟，别让她一直开口
PIR_VISIT_QUIET_MS = 600000   # 要安静满 10 分钟，下一次来才算"新的一次到访"
                              # （2026-11-22：2 分钟冷却 + 见边沿就算，一晚发出去 20 条
                              #   "你又来了"，她把人当门铃了）

# ---- 界面 ----
START_PAGE = 0        # 开机停在 DOLL 立绘页（2026-11-27 他要求放首页）
AUTO_ROTATE = False   # 自动轮播：False = 不自己翻，停在 START_PAGE（2026-11-23 关）
ROTATE_IDLE_MS = 15000   # 最后一次按键之后安静这么久，才开始自己翻
ROTATE_MS = 6000         # 每页默认停多久
# 单独照顾两页：大脸是"她"，时钟要看清，给长一点
ROTATE_DWELL = {1: 10000, 6: 8000}
