# -*- coding: utf-8 -*-
"""下载仓库 zip、列出里面的源码文件、删掉 zip。
API 限流了，走 codeload 免鉴权下载，稳。"""
import os
import sys
import tempfile
import urllib.request
import zipfile

REPOS = [
    ("Rayan7717/Focus_Bot_Desktop_Pet_Based_on_esp32C3", "main"),
    ("SeanChangX/QBIT", "main"),
    ("newtosh/calico", "main"),
    ("Keralots/SmallOLED-PCMonitor", "main"),
    ("MiinkLab/ai-dev-dashboard-matrix", "main"),
    ("brnomt/DeskPal", "main"),
    ("dulnith-liyanage/desk-companion", "main"),
    ("ClaudeMarais/Airsoft-HUD", "main"),
    ("m5stack/StackChan", "main"),
    ("78/xiaozhi-esp32", "main"),
]

SKIP_EXT = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".mov", ".stl",
            ".step", ".stp", ".zip", ".pdf", ".wav", ".mp3", ".bin", ".ttf",
            ".otf", ".ico", ".icns", ".svg", ".jpe", ".qgif", ".anim")


def listing(repo, branch):
    url = "https://codeload.github.com/%s/zip/refs/heads/%s" % (repo, branch)
    fd, tmp = tempfile.mkstemp(suffix=".zip")
    os.close(fd)
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "dsh-doc"})
        with urllib.request.urlopen(req, timeout=180) as r, open(tmp, "wb") as f:
            total = 0
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                f.write(chunk)
                total += len(chunk)
        print("  zip %.1f MB" % (total / 1048576.0))
        out = []
        with zipfile.ZipFile(tmp) as z:
            for info in z.infolist():
                if info.is_dir():
                    continue
                p = info.filename.split("/", 1)[-1]
                low = p.lower()
                if any(low.endswith(e) for e in SKIP_EXT):
                    continue
                out.append((info.file_size, p))
        out.sort(reverse=True)
        return out
    finally:
        try:
            os.remove(tmp)
        except Exception:
            pass


if __name__ == "__main__":
    only = sys.argv[1] if len(sys.argv) > 1 else None
    for repo, br in REPOS:
        if only and only not in repo:
            continue
        print("=" * 72)
        print(repo)
        try:
            files = listing(repo, br)
            print("  源码文件 %d 个" % len(files))
            for sz, p in files[:45]:
                print("   %9d  %s" % (sz, p))
        except Exception as e:
            print("  ERR:", type(e).__name__, e)
    print("done")
