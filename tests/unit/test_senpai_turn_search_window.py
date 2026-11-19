"""「まとめ」「結果を残す」の該当ターン検索の窓が、先輩履歴の表示範囲以上であることを固定する。"""
import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def _const(path: str, name: str) -> int:
    text = (REPO / path).read_text(encoding="utf-8")
    return int(re.search(rf"^{name}\s*=\s*(\d+)", text, re.M).group(1))


