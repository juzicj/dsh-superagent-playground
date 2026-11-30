import os

# 2026-11-22 修：这个脚本原来是给板子上的 MicroPython 用的，
# 在 PC 上跑两个坑——open() 默认按 GBK 读 UTF-8 源码（全 FAIL），
# 末尾调 gc.mem_free() 在 CPython 上不存在（直接抛异常）。
files = [f for f in os.listdir() if f.endswith('.py')]
print("文件:", files)
bad = 0
for f in files:
    try:
        src = open(f, encoding='utf-8').read()
        compile(src, f, 'exec')
        print("  OK   ", f, len(src), "bytes")
    except Exception as e:
        bad += 1
        print("  FAIL ", f, e)
print("结果:", "全部通过" if bad == 0 else "%d 个失败" % bad)
