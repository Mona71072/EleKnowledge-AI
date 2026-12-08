#!/usr/bin/env python3
"""Resolve document_number refs against kb-document-index.jsonl."""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping
import json
import re
from datetime import date, datetime, timezone
from pathlib import Path
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[2]
INDEX = ROOT / "knowledge" / "registry" / "kb-document-index.jsonl"
CARDS = ROOT / "knowledge" / "cards"
OUT = ROOT / "knowledge" / "registry" / "kb-ref-resolution.jsonl"
REPORT = ROOT / "knowledge" / "validation" / "kb-ref-status-wave1-2.md"

CATALOG_MD = "docs/kb-metadata-catalog-2026-08-26.md"
VERSION_SUFFIX = re.compile(r"-(?P<edition>[JBE])(?:-[A-Z])?|-(?P<unknown>_)|_(?P<under>B)", re.I)
# 業務番号が版記号（-J・-B・-E）で終わる場合、その後ろの 1 文字（例: C-18-D60.1-J → -G）も版記号とみなす
SINGLE_LETTER_VERSION = re.compile(r"-[A-Z]", re.I)
EDITION_TAIL = re.compile(r"-[JBE]$", re.I)
EDITION_PRIORITY = {"J": 0, "B": 1, "E": 2}


class IncompleteKbListingError(ValueError):
    """The KB filename inventory could not be proven complete."""

DOC_ALIASES = {
    "S-EL-323": ["S-EL-323", "S-EL-323.1", "S-EL・323"],
    "S-EL・323": ["S-EL-323", "S-EL-323.1", "S-EL・323"],
}

# Lists 通称 → カタログ上の図番（2026-08-26 実測一覧で filename 存在を確認済み）
LIST_LABEL_TO_CATALOG_STEM = {
    "VFGLF据付調整資料抜粋_シーケンス表示": "C-7-C3900-J-E",
}

# Lists 資料番号がカタログに無いときの関連 KB（要 content_reviewed）
RELATED_IN_CATALOG = {
    "S-1-Z06.1": [
        {
            "document_number": "TI-1371",
            "kb_filename": "TI-1371.pdf",
            "kb_category": "テクニカルインフォメーション",
            "note": "BSER-CP・長周期振動（Lists S-1-Z06.1 の代替探索候補）",
        }
    ],
}


def normalize_ref(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("document number must be a string")
    s = raw.strip().strip('"\'').replace("・", "-")
    s = re.sub(r"\s+", "", s)
    if s.lower().endswith(".pdf"):
        s = s[:-4]
    return s


def stem(filename: str) -> str:
    if filename.lower().endswith(".pdf"):
        return filename[:-4]
    return filename


class IndexEntry(NamedTuple):
    filename: str
    file_stem: str
    category: str
    model_type: str | None
    catalog_as_of: str
    s3_key: str | None = None


def load_index() -> list[IndexEntry]:
    entries: list[IndexEntry] = []
    for line in INDEX.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        entries.append(
            IndexEntry(
                filename=row["filename"],
                file_stem=row["file_stem"],
                category=row.get("category") or "",
                model_type=row.get("model_type"),
                catalog_as_of=row.get("catalog_as_of") or "unknown",
            )
        )
    return entries


def _entry_values(entry):
    """(filename, stem, category, model_type, catalog_as_of, s3_key) を返す。s3_key は無ければ None。"""
    if isinstance(entry, IndexEntry):
        return entry.filename, entry.file_stem, entry.category, entry.model_type, entry.catalog_as_of, entry.s3_key
    if isinstance(entry, str):
        if not entry.strip():
            raise ValueError("each KB entry must have a non-empty filename")
        return entry, stem(entry), "", None, "unknown", None
    if isinstance(entry, Mapping) and isinstance(entry.get("filename"), str):
        filename = entry["filename"].strip()
        if not filename:
            raise ValueError("each KB entry must have a non-empty filename")
        s3_key = entry.get("s3_key")
        return (filename, stem(filename), entry.get("category") or "", entry.get("model_type"),
                entry.get("catalog_as_of", "unknown"), s3_key if isinstance(s3_key, str) else None)
    raise ValueError("each KB entry must have a filename")


def _sorted_pairs(rows) -> list[tuple[str, str | None]]:
    """(filename, s3_key) を filename→key の順に並べる（同名の別 key も残す）。"""
    return sorted({(row[0], row[5]) for row in rows}, key=lambda pair: (pair[0], pair[1] or ""))


def _version_priority(variant: str, remainder: str) -> int | None:
    """業務番号の後ろが版記号だけなら優先順位を返す（前方一致の別資料・追補なら None）。"""
    # 版記号で終わる業務番号の後ろの 1 文字は、-B/-E/-J でも版違いとして同じ優先順位にする
    if SINGLE_LETTER_VERSION.fullmatch(remainder) and EDITION_TAIL.search(variant):
        return 3
    match = VERSION_SUFFIX.fullmatch(remainder)
    if match:
        edition = match.group("edition") or (match.group("under") or "")
        return EDITION_PRIORITY.get(edition.upper(), 3)
    return None


def resolve_one(ref: str, entries: list[IndexEntry], *, resolved_at: str | None = None,
                source_type: str = "static_snapshot") -> dict:
    """Resolve conservatively; a static snapshot is never proof of current KB presence."""
    resolved_at = resolved_at or datetime.now(timezone.utc).date().isoformat()
    try:
        if date.fromisoformat(resolved_at).isoformat() != resolved_at:
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("resolved_at must be YYYY-MM-DD")
    normalized_ref = normalize_ref(ref)
    if not normalized_ref:
        raise ValueError("document number must not be empty")
    rows = [_entry_values(entry) for entry in entries]
    if not rows:
        raise ValueError("KB filename list must not be empty")
    variants = [normalize_ref(ref)] + [normalize_ref(v) for v in DOC_ALIASES.get(ref, [])]
    seen: set[str] = set()
    variants = [v for v in variants if not (v in seen or seen.add(v))]

    for variant in variants:
        exact = [row for row in rows if normalize_ref(row[1]) == variant]
        if exact:
            pairs = sorted(((row[0], row[5]) for row in exact), key=lambda pair: (pair[0], pair[1] or ""))
            names = [pair[0] for pair in pairs]
            row = exact[0]
            result = {"document_number": ref, "kb_verify_status": "catalog_matched" if len(names) == 1 else "catalog_ambiguous",
                      "match_kind": "exact", "kb_filename": names[0] if len(names) == 1 else None,
                      "candidates": names, "candidate_keys": [pair[1] for pair in pairs]}
            if len(names) == 1:
                result.update(kb_category=row[2], model_type=row[3])
            return _decorate_result(result, row[4], source_type, resolved_at)

    mapped = LIST_LABEL_TO_CATALOG_STEM.get(ref)
    if mapped:
        inner = resolve_one(mapped, entries, resolved_at=resolved_at, source_type=source_type)
        if inner.get("kb_verify_status") == "catalog_matched":
            inner["document_number"] = ref
            inner["match_kind"] = "list_label_map"
            inner["catalog_stem"] = mapped
            return inner

    version_hits = []
    prefix_hits = []
    for variant in variants:
        if not re.match(r"^[A-Z0-9][A-Z0-9.-]{2,}$", variant):
            continue
        for row in rows:
            candidate_stem = normalize_ref(row[1])
            if not candidate_stem.startswith(variant):
                continue
            priority = _version_priority(variant, candidate_stem[len(variant):])
            if priority is not None:
                version_hits.append((priority, row))
            else:
                prefix_hits.append(row)
    if version_hits:
        priority = min(item[0] for item in version_hits)
        winners = sorted((item[1] for item in version_hits if item[0] == priority),
                         key=lambda row: (row[0], row[5] or ""))
        result = {"document_number": ref, "kb_verify_status": "catalog_matched" if len(winners) == 1 else "catalog_ambiguous",
                  "match_kind": "version_suffix", "kb_filename": winners[0][0] if len(winners) == 1 else None,
                  "candidates": [row[0] for row in winners], "candidate_keys": [row[5] for row in winners]}
        if len(winners) == 1:
            result.update(kb_category=winners[0][2], model_type=winners[0][3])
        return _decorate_result(result, winners[0][4], source_type, resolved_at)
    if prefix_hits:
        pairs = _sorted_pairs(prefix_hits)
        result = {"document_number": ref, "kb_verify_status": "catalog_ambiguous", "match_kind": "prefix",
                  "kb_filename": None, "candidates": [pair[0] for pair in pairs],
                  "candidate_keys": [pair[1] for pair in pairs]}
        return _decorate_result(result, prefix_hits[0][4], source_type, resolved_at)

    row = {
        "document_number": ref,
        "kb_verify_status": "not_in_catalog",
        "match_kind": "none",
        "catalog_as_of": rows[0][4],
        "catalog_source": CATALOG_MD if source_type == "static_snapshot" else source_type,
        "kb_resolved_at": resolved_at,
        "source_type": source_type,
        "current_presence_proven": source_type == "live_s3",
    }
    related = RELATED_IN_CATALOG.get(ref)
    if related:
        row["related_in_catalog"] = related
    return row


def _decorate_result(result, catalog_as_of, source_type, resolved_at):
    result.update(catalog_as_of=catalog_as_of, kb_resolved_at=resolved_at,
                  source_type=source_type, current_presence_proven=(source_type == "live_s3"))
    if source_type == "static_snapshot":
        result["catalog_source"] = CATALOG_MD
    return result


def fetch_s3_kb_filenames(s3_client, *, bucket: str, prefix: str, fetched_at: str | None = None) -> dict:
    """Read every S3 .metadata.json under prefix. Never returns partial inventories as complete."""
    if not bucket or not prefix:
        raise ValueError("bucket and prefix are required")
    fetched_at = fetched_at or datetime.now(timezone.utc).isoformat(timespec="seconds")
    keys = []
    token = None
    try:
        while True:
            request = {"Bucket": bucket, "Prefix": prefix}
            if token:
                request["ContinuationToken"] = token
            page = s3_client.list_objects_v2(**request)
            if not isinstance(page, dict) or "IsTruncated" not in page or (page.get("IsTruncated") and not page.get("NextContinuationToken")):
                raise IncompleteKbListingError("KB listing page is incomplete")
            if "Contents" not in page or not isinstance(page["Contents"], list):
                raise IncompleteKbListingError("KB listing page is incomplete")
            if any(not isinstance(item, dict) or not isinstance(item.get("Key"), str) for item in page["Contents"]):
                raise IncompleteKbListingError("KB listing page is incomplete")
            keys.extend(item["Key"] for item in page["Contents"] if isinstance(item, dict) and isinstance(item.get("Key"), str)
                        and item["Key"].endswith(".metadata.json"))
            if not page["IsTruncated"]:
                break
            token = page["NextContinuationToken"]
        filenames = []
        entries: list[dict] = []
        for key in keys:
            obj = s3_client.get_object(Bucket=bucket, Key=key)
            body = obj.get("Body")
            raw = body.read() if hasattr(body, "read") else body
            metadata = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
            filename = (metadata.get("metadataAttributes") or {}).get("filename")
            if not isinstance(filename, str) or not filename.strip():
                raise IncompleteKbListingError("KB metadata filename is missing")
            filenames.append(filename.strip())
            entries.append({"filename": filename.strip(), "s3_key": key})
        if not filenames:
            raise IncompleteKbListingError("KB filename list is empty")
    except IncompleteKbListingError:
        raise
    except Exception as exc:
        raise IncompleteKbListingError("KB filename listing is incomplete") from exc
    # 同じ filename でも別の key（別の文書）は別の候補として残し、照合で一意と誤判定しない
    # entries は S3 上の metadata オブジェクトの key（同名の別 key を区別するため）。filenames は従来どおり
    return {"filenames": sorted(filenames), "entries": sorted(entries, key=lambda e: (e["filename"], e["s3_key"])),
            "count": len(filenames), "prefix": prefix,
            "fetched_at": fetched_at, "complete": True, "source_type": "live_s3"}


def candidate_label(result: Mapping) -> str:
    """人が読む候補表示。同じ filename の候補が 2 件以上ある場合だけ S3 key を付ける。"""
    if result.get("kb_filename"):
        return str(result["kb_filename"])
    names = list(result.get("candidates") or [])
    if not names:
        return "—"
    keys = list(result.get("candidate_keys") or [])
    counts = Counter(names)
    labels = []
    for index, name in enumerate(names):
        key = keys[index] if index < len(keys) else None
        labels.append(f"{name}（key: {key}）" if counts[name] > 1 and key else name)
    return "候補: " + ", ".join(labels)


PUBLIC_KB_STATUSES = {"catalog_matched", "content_reviewed", "not_in_catalog", "pending", "catalog_ambiguous"}


def validate_publication_refs(source_refs, *, draft=False):
    """Validate KB evidence for publication; draft mode permits pending/ambiguous refs."""
    if not isinstance(source_refs, list):
        raise ValueError("source_refs must be a list")
    for ref in source_refs:
        if not isinstance(ref, dict) or ref.get("ref_type") != "kb_document":
            continue
        status = ref.get("kb_verify_status")
        filename = ref.get("kb_filename", "")
        if not isinstance(filename, str):
            raise ValueError("kb_filename must be a string")
        if status not in PUBLIC_KB_STATUSES:
            raise ValueError("kb_document has a status outside the contract")
        if status in {"catalog_matched", "content_reviewed"} and not filename:
            raise ValueError("resolved kb_document requires kb_filename")
        if status == "not_in_catalog" and filename:
            raise ValueError("not_in_catalog kb_document must have an empty kb_filename")
        resolved_at = ref.get("kb_resolved_at")
        if resolved_at is not None:
            try:
                if not isinstance(resolved_at, str) or date.fromisoformat(resolved_at).isoformat() != resolved_at:
                    raise ValueError
            except (TypeError, ValueError):
                raise ValueError("kb_resolved_at must be YYYY-MM-DD")
        if not draft and status in {"pending", "catalog_ambiguous"}:
            raise ValueError("publication blocked by unresolved kb_document")
    return True


def audit_publication_refs(cards):
    """Report-only audit of published cards; does not edit or reject existing snapshots."""
    violations = []
    for card in cards:
        try:
            validate_publication_refs(card.get("source_refs", []))
        except ValueError as exc:
            violations.append({"knowledge_id": card.get("knowledge_id", "unknown"), "reason": str(exc)})
    return violations


def collect_refs() -> list[tuple[str, str]]:
    """Return (knowledge_id, document_number) from card frontmatter."""
    pairs: list[tuple[str, str]] = []
    for path in sorted(CARDS.rglob("*.md")):
        if path.name.startswith("_"):
            continue
        text = path.read_text(encoding="utf-8")
        if not text.startswith("---"):
            continue
        end = text.find("\n---", 3)
        fm = text[3:end] if end != -1 else ""
        kid_m = re.search(r"^knowledge_id:\s*(\S+)", fm, re.M)
        if not kid_m:
            continue
        kid = kid_m.group(1)
        in_kb = False
        for line in fm.splitlines():
            if re.match(r"\s*-\s*ref_type:\s*kb_document\b", line):
                in_kb = True
                continue
            if in_kb and re.match(r"\s*-\s*ref_type:\s*\w+", line):
                in_kb = False
            if in_kb:
                m = re.match(r'\s*document_number:\s*["\']?([^"\']+)', line)
                if m:
                    pairs.append((kid, m.group(1).strip()))
    return pairs


def main() -> None:
    if not INDEX.exists():
        raise SystemExit("Run build_kb_document_index.py first")

    entries = load_index()
    rows: list[dict] = []
    for kid, doc in collect_refs():
        row = resolve_one(doc, entries)
        row["knowledge_id"] = kid
        rows.append(row)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")

    as_of = entries[0].catalog_as_of if entries else "?"
    lines = [
        "# Wave1/2 KB 資料番号 — カタログ突合",
        "",
        "> 正本: **`docs/kb-metadata-catalog-2026-08-26.md`**（S3 実測 **3,745** 件。C資料 729 / TI 308 / 据付基準 121 等）",
        "> 本文確認前の **filename 突合** のみ。`content_reviewed` は PDF 確認後。",
        f"> 機械可読: `registry/kb-document-index.jsonl`（catalog_as_of: {as_of}）",
        "",
        "| knowledge_id | document_number | 状態 | KB filename | category |",
        "| --- | --- | --- | --- | --- |",
    ]
    for r in rows:
        fn = candidate_label(r)
        if r.get("catalog_stem"):
            fn = f"{fn}（図番 `{r['catalog_stem']}`）"
        lines.append(
            f"| {r['knowledge_id']} | {r['document_number']} | {r['kb_verify_status']} | {fn} | {r.get('kb_category') or '—'} |"
        )
    related_rows = [r for r in rows if r.get("related_in_catalog")]
    if related_rows:
        lines.extend(["", "## カタログ未収載だが関連 PDF あり（Lists 番号の探索候補）", ""])
        for r in related_rows:
            for rel in r["related_in_catalog"]:
                lines.append(
                    f"- **{r['knowledge_id']}** / Lists `{r['document_number']}` → `{rel['kb_filename']}`（{rel['note']}）"
                )
    absent = [r for r in rows if r["kb_verify_status"] == "not_in_catalog" and not r.get("related_in_catalog")]
    if absent:
        lines.extend(
            [
                "",
                "## カタログに filename 無し（2026-08-26 時点）",
                "",
                "以下は `kb-metadata-catalog-2026-08-26.md` 全件および旧 TSV を **図番文字列で検索** しても該当 PDF 名が無い。",
                "",
            ]
        )
        for r in absent:
            lines.append(f"- `{r['document_number']}`（{r['knowledge_id']}）")
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(json.dumps({"resolved": len(rows), "report": str(REPORT.relative_to(ROOT))}, ensure_ascii=False))


if __name__ == "__main__":
    main()
