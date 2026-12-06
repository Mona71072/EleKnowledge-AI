"""じっくり調べるのワーカーと根拠の保存で共通に使う、根拠の読み取りの小さな関数。"""

import re
import unicodedata

MAX_EVIDENCE_CHARS = 2000
COMMON_MODEL_VALUES = frozenset({"*", "general"})
PAGE_KEYS = ("x-amz-bedrock-kb-document-page-number", "x-amz-bedrock-kb-page-number")
# 前の回の根拠を保存するときに残すメタデータ（機種・分類・ページ・題名の照合と表示に要るものだけ）
STORED_METADATA_KEYS = ("model_type", "category", "title") + PAGE_KEYS


def norm(value) -> str:
    return unicodedata.normalize("NFKC", str(value)).strip().lower()


def model_elements(raw) -> list:
    """KB の model_type（str / list 混在）を正規化した機種名要素に分ける（app._model_type_elements と同じ区切り）。"""
    if raw is None:
        return []
    values = raw if isinstance(raw, (list, tuple)) else re.split(r"[,/]", str(raw))
    return [norm(value) for value in values if str(value).strip()]


def is_common_model(raw) -> bool:
    """全機種共通の資料か（要素なし、または全要素が '*' / 'general'）。app._is_common_model_type と同じ判定。"""
    elements = model_elements(raw)
    return not elements or all(element in COMMON_MODEL_VALUES for element in elements)


def page_of(metadata):
    page = None
    for key in PAGE_KEYS:
        if metadata.get(key) not in (None, ""):
            page = metadata.get(key)
            break
    if isinstance(page, float) and page.is_integer():
        return int(page)
    if isinstance(page, (int, str)) and str(page).strip():
        return page
    return None


def document_name(item) -> str:
    """表示する資料名。法令・ノウハウは組み立てた名前、技術資料は URI のファイル名。"""
    if item.get("sourceKind") in ("law", "knowhow") and item.get("label"):
        return item["label"]
    return item["uri"].rsplit("/", 1)[-1]
