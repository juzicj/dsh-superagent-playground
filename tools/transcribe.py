# 转写参考音频，给语音克隆当 ref_text
# 用法：python transcribe.py <音频> [模型大小]
import os
import sys

# 这个沙箱里 HOME 是坏的，huggingface_hub 会直接崩，所以把缓存全部指到工作区
CACHE = os.path.join(os.path.dirname(__file__), "..", "cache")
os.makedirs(CACHE, exist_ok=True)
os.environ["HOME"] = CACHE
os.environ["USERPROFILE"] = CACHE
os.environ["HF_HOME"] = os.path.join(CACHE, "hf")
os.environ["XDG_CACHE_HOME"] = os.path.join(CACHE, "xdg")
os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"
os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"

from faster_whisper import WhisperModel


def main():
    audio = sys.argv[1]
    size = sys.argv[2] if len(sys.argv) > 2 else "small"

    model = WhisperModel(
        size,
        device="cpu",
        compute_type="int8",
        download_root=os.path.join(CACHE, "whisper"),
    )
    segments, info = model.transcribe(
        audio,
        language="zh",
        beam_size=5,
        vad_filter=True,
        condition_on_previous_text=False,
    )
    print(f"[lang={info.language} dur={info.duration:.2f}s 模型={size}]", file=sys.stderr)
    text = "".join(seg.text for seg in segments).strip()
    print(text)


if __name__ == "__main__":
    main()
