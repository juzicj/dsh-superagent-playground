# tools/ocr.py —— 给图片/表情包认字（2026-11-06）
#
# 为什么需要它：她的 dsh 包里**没有读图工具**，但代码里一直写着"用读图工具打开看"（等于骗她）。
# 表情包的关键信息通常就是上面的字（"纯畜生""有本事骂我"），认字能解决大部分场景。
#
# 用法： python ocr.py <图片路径> [<图片路径> ...]
# 输出： 每行一个 JSON：{"file": "...", "text": "..."}（UTF-8，中文路径安全）
# 失败： {"file": "...", "error": "..."}
import sys
import json
import warnings

warnings.filterwarnings("ignore")

def main():
    paths = sys.argv[1:]
    if not paths:
        print(json.dumps({"error": "没有传图片路径"}, ensure_ascii=False))
        return
    try:
        import numpy as np
        import cv2
        import easyocr
    except Exception as e:
        for p in paths:
            print(json.dumps({"file": p, "error": "依赖缺失: %s" % e}, ensure_ascii=False))
        return

    # 2026-11-22：模型以前被下载到项目里一个字面量 `~` 目录（家目录没展开），
    # 所以一直报 Missing ...\.EasyOCR\model\craft_mlt_25k.pth。
    # 现在模型在项目的 cache\easyocr-model\，这里显式指过去，不再依赖用户家目录。
    import os
    here = os.path.dirname(os.path.abspath(__file__))
    model_dir = os.path.join(os.path.dirname(here), "cache", "easyocr-model")
    try:
        reader = easyocr.Reader(
            ["ch_sim", "en"], gpu=False, download_enabled=False, verbose=False,
            model_storage_directory=model_dir,
            user_network_directory=model_dir,
        )
    except Exception as e:
        for p in paths:
            print(json.dumps({"file": p, "error": "模型加载失败: %s" % e}, ensure_ascii=False))
        return

    for p in paths:
        try:
            # 中文路径必须走 fromfile + imdecode，cv2.imread 会直接返回 None
            buf = np.fromfile(p, dtype=np.uint8)
            img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
            if img is None:
                print(json.dumps({"file": p, "error": "读不出图"}, ensure_ascii=False))
                continue
            res = reader.readtext(img, detail=0)
            text = " ".join(x.strip() for x in res if x and x.strip())
            print(json.dumps({"file": p, "text": text[:120]}, ensure_ascii=False))
        except Exception as e:
            print(json.dumps({"file": p, "error": repr(e)[:120]}, ensure_ascii=False))

if __name__ == "__main__":
    main()
