# 合成测试：Python 路径解析（不碰真实 state/ / config.json）
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "_esp32server" / "llm_proxy"))

from project_paths import is_absolute_path, repo_root, resolve_from_root  # noqa: E402

failed = 0


def check(name, fn):
    global failed
    try:
        fn()
        print(f"ok  {name}")
    except Exception as e:
        failed += 1
        print(f"FAIL {name}: {e}", file=sys.stderr)


def test_root():
    assert repo_root() == ROOT


def test_empty_stays_empty():
    assert resolve_from_root("") is None
    assert resolve_from_root(None) is None
    assert resolve_from_root("   ") is None
    assert resolve_from_root("", default="") is None
    assert resolve_from_root("", default=None) is None


def test_empty_uses_default():
    got = resolve_from_root("", default="state")
    assert got == (ROOT / "state").resolve()
    got = resolve_from_root(None, default="workspace/歌曲")
    assert got == (ROOT / "workspace/歌曲").resolve()


def test_relative_and_absolute():
    assert resolve_from_root("logs") == (ROOT / "logs").resolve()
    win = Path(r"C:\Users\a\qqbot\state")
    assert is_absolute_path(r"C:\Users\a\qqbot\state")
    assert is_absolute_path("D:/rvc-cpu")
    assert resolve_from_root(r"C:\Users\a\qqbot\state") == Path(r"C:\Users\a\qqbot\state")
    assert resolve_from_root("D:/rvc-cpu") == Path("D:/rvc-cpu")


check("repo_root 是项目根", test_root)
check("空串保持为空，不落到项目根", test_empty_stays_empty)
check("空串在有默认值时用默认值", test_empty_uses_default)
check("相对路径按根解析，绝对路径原样返回", test_relative_and_absolute)

if failed:
    print(f"{failed} failed")
    sys.exit(1)
print("all passed")
