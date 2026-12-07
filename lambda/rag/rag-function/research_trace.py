"""じっくり調べるの検索トレース（第 2 版、docs/api/rag-research.md T1〜T5）。

通常モードのトレース（retrieval_trace.py、schemaVersion 1）と同じく chatlogs の回答の行に
`retrievalTrace` として置く。根拠・候補・主張の本文は持たない（字数とハッシュだけ）。
"""

import hashlib
import os

import research_worker_common as common
import retrieval_trace

SCHEMA_VERSION = 2
MAX_CANDIDATE_ROWS = 100
MAX_QUERY_CHARS = 200


def _hash(text):
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest() if text else None


def new_state(logic_version=None):
    return {
        "logicVersion": logic_version or os.environ.get("RAG_LOGIC_VERSION", "unknown"),
        "plan": None, "searches": [], "rerank": [], "candidates": [],
        "previous": {"rounds": 0, "loaded": 0, "used": 0, "droppedByCondition": 0, "droppedByHash": 0},
        "aspects": [], "judge": [], "claims": [], "timings": {}, "generation": [],
        "stopReason": None,
    }


def search_row(record):
    return {
        "round": record.get("round", "initial"), "source": record.get("source", "document"),
        "query": (record.get("query") or "")[:MAX_QUERY_CHARS], "purpose": (record.get("purpose") or "")[:100],
        "returned": record.get("returned"), "afterPostFilter": record.get("afterPostFilter"),
        "latencyMs": record.get("latencyMs"), "failed": bool(record.get("failed")),
    }


def candidate_rows(merged, outcomes, chunk_text, source_uri_key, round_name):
    """T2: 候補ごとの判定（本文なし）。`outcomes` は select_research_evidence が書いた id(結果) → 判定。"""
    rows = []
    for result in merged:
        metadata = result.get("metadata") or {}
        text = (chunk_text(result) or "").strip()
        rows.append({
            "round": round_name, "sourceKind": "document",
            "documentName": (metadata.get(source_uri_key) or "").rsplit("/", 1)[-1] or None,
            "page": common.page_of(metadata), "score": result.get("score"),
            "rerankScore": result.get("rerankScore"), "textHash": _hash(text),
            "originalLength": len(text), "outcome": outcomes.get(id(result), "not_considered"),
        })
    return rows


def claim_rows(verified, rejected_with_reason, unsupported_ids, unverified):
    rows = []
    for claim in verified:
        rows.append({"claimId": claim.get("claimId"), "outcome": "supported"})
    for claim, reason in rejected_with_reason:
        rows.append({"claimId": claim.get("claimId"), "outcome": reason})
    for claim_id in unsupported_ids:
        rows.append({"claimId": claim_id, "outcome": "unverified" if unverified else "unsupported"})
    return rows


def claim_details(claims_by_id, rows):
    detailed = []
    for row in rows:
        claim = claims_by_id.get(row["claimId"]) or {}
        detailed.append({
            **row, "section": claim.get("section"), "aspectId": claim.get("aspectId"),
            "evidenceIds": [ref for ref in claim.get("evidenceIds") or [] if isinstance(ref, str)][:5],
        })
    return detailed


def evidence_rows(evidence):
    return [{
        "id": item["id"], "sourceKind": item.get("sourceKind", "document"),
        "round": item.get("round", "current"), "documentName": common.document_name(item),
        "page": common.page_of(item.get("metadata") or {}), "chars": len(item.get("text") or ""),
        "textHash": item.get("textHash"), "score": item.get("score"), "rerankScore": item.get("rerankScore"),
    } for item in evidence]


def build(state, *, evidence, base_item_bytes=0):
    """T1〜T5: 保存する形にし、項目の上限に収める。"""
    candidates = state["candidates"]
    trace = {
        "schemaVersion": SCHEMA_VERSION,
        "mode": "research",
        "logicVersion": state["logicVersion"],
        "plan": state["plan"],
        "searchAttempts": [search_row(row) for row in state["searches"]],
        "searchAttemptCount": len(state["searches"]),
        "rerank": state["rerank"],
        "candidates": candidates[:MAX_CANDIDATE_ROWS],
        "candidateCount": len(candidates),
        "previous": state["previous"],
        "evidence": evidence_rows(evidence),
        "aspects": state["aspects"],
        "judge": state["judge"],
        "claims": state["claims"],
        "stopReason": state["stopReason"],
        "generation": state["generation"],
        "latencyMs": state["timings"],
        "truncatedTrace": len(candidates) > MAX_CANDIDATE_ROWS,
        "truncationReason": "candidate_limit" if len(candidates) > MAX_CANDIDATE_ROWS else None,
    }
    return retrieval_trace.enforce_trace_size(trace, base_item_bytes=base_item_bytes)
