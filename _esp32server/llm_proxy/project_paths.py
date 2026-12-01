"""Resolve paths against the qqbot project root. Absolute paths are kept as-is."""
from __future__ import annotations

import os
import re
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
_WINABS = re.compile(r"^[A-Za-z]:[\\/]")


def repo_root() -> Path:
    return _ROOT


def is_absolute_path(p: str) -> bool:
    if not p:
        return False
    if os.path.isabs(p):
        return True
    if _WINABS.match(p) or p.startswith("\\\\") or p.startswith("//"):
        return True
    return False


def resolve_from_root(
    p: str | os.PathLike[str] | None,
    default: str | os.PathLike[str] | None = None,
) -> Path | None:
    """相对路径按项目根解析；绝对路径原样返回；空串保持为空（返回 None），不落到项目根。"""
    raw = "" if p is None else str(p).strip()
    if not raw:
        raw = "" if default is None else str(default).strip()
    if not raw:
        return None
    if is_absolute_path(raw):
        return Path(raw)
    return (repo_root() / raw).resolve()
