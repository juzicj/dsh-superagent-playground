# anim.py —— 全屏动画播放器（128x64 单色）
#
# 片源：Focus Bot (MIT) —— https://github.com/Rayan7717/Focus_Bot_Desktop_Pet_Based_on_esp32C3
#      它的 18 个情绪动画，每个 60 帧 / 10fps / 128x64。
#      原始格式是 C 头文件里的 RLE，已由 tools/anim_pack.py 转成：
#      /anim/<名字>.bin = 60 帧 × 1024 字节，**页寻址(VLSB)顺序**
#
# 页寻址顺序正好等于 oled_p.OLED.buf 的排布，所以播放时不用 framebuf，
# 直接把 1024 字节 readinto 到 d.buf，然后 d.show() —— 零转换、最快。
#
# 加新动画：
#   1) 把 <名字>.h 丢进 _anim_src/
#   2) python tools/anim_pack.py _anim_src _anim_out
#   3) deploy_c3.py --anim 传上去

import os

W, H, PAGE = 128, 64, 8
FRAME = W * PAGE          # 1024


class Clip:
    __slots__ = ("f", "n", "fps", "ri")

    def __init__(self, path, fps=10):
        self.f = open(path, "rb")
        try:
            size = os.stat(path)[6]
        except Exception:
            size = FRAME * 60
        self.n = size // FRAME if size >= FRAME else 1
        self.fps = fps
        # 有的 MicroPython 端口没有 readinto，退化成 read + 切片赋值
        self.ri = hasattr(self.f, "readinto")

    def read(self, i, dst):
        """把第 i 帧读进 dst（必须是 1024 字节的 bytearray）"""
        self.f.seek((i % self.n) * FRAME)
        if self.ri:
            self.f.readinto(dst)
        else:
            dst[:] = self.f.read(FRAME)

    def close(self):
        try:
            self.f.close()
        except Exception:
            pass


CLIPS = {}


def load(dirname="/anims"):
    """开机扫一遍动画目录。目录不存在 / 文件坏了都只是跳过，不影响主程序

    注意：目录**不能**叫 /anim —— 会和 anim.py 撞名，MicroPython 会把那个目录
    当命名空间包，import anim 拿到一个空模块，main.py 一启动就 AttributeError。
    （2026-11-23 当场踩过）
    """
    try:
        names = os.listdir(dirname)
    except Exception:
        print("没有动画目录", dirname)
        return CLIPS
    for name in names:
        if not name.endswith(".bin"):
            continue
        key = name[:-4]
        try:
            CLIPS[key] = Clip(dirname + "/" + name)
        except Exception as e:
            print("动画加载失败", name, e)
    if CLIPS:
        print("动画:", ", ".join(sorted(CLIPS)))
    else:
        print("动画目录是空的")
    return CLIPS


def has(name):
    return name in CLIPS


def names():
    return sorted(CLIPS)
