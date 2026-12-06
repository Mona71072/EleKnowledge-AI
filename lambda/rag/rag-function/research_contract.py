"""じっくり調べるの結果の契約（design-2026-09-24-rag-two-modes.md §11.7 / docs/api/rag-research.md R1〜R7）。

画面の表示形式とは別の構造化データ。既存の `research` 項目（G1〜G9）は変えず、ここで組み立てた項目を足す。
安全上の区別（ノウハウ・法令未確認・根拠不足）は文章ではなく項目で持つ。純粋関数だけを置く。
"""

CONTRACT_VERSION = 1

RESPONSE_TYPES = ("answer", "partial", "clarify", "not_found")
SOURCE_KINDS = ("document", "law", "knowhow")
ROUNDS = ("current", "previous")


def _source_kind(item: dict) -> str:
    kind = item.get("sourceKind") or "document"
    return kind if kind in SOURCE_KINDS else "document"


def _round(item: dict) -> str:
    value = item.get("round") or "current"
    return value if value in ROUNDS else "current"


def contract_evidence(evidence: list, summary: list) -> list:
    """R3: 根拠ごとの資料・ページ・機種・版・本文のハッシュ・種別・取得した回。本文は持たない。

    `summary` は research_worker.research_evidence_summary の結果（同じ順・同じ id）。
    """
    by_id = {item.get("id"): item for item in evidence or []}
    rows = []
    for row in summary or []:
        source = by_id.get(row.get("id"), {})
        model_type = (source.get("metadata") or {}).get("model_type")
        if isinstance(model_type, (list, tuple)):
            model_type = ",".join(str(value) for value in model_type)
        rows.append({
            **row,
            "modelType": str(model_type)[:200] if model_type not in (None, "") else None,
            "sourceKind": _source_kind(source),
            "round": _round(source),
        })
    return rows


def contract_claims(claims: list, evidence_rows: list) -> list:
    """R2: 採用した主張ごとの裏付けの状態。否定・未照合の主張は入れない（G4）。"""
    kind_by_id = {row["id"]: row["sourceKind"] for row in evidence_rows}
    rows = []
    for claim in claims or []:
        refs = [ref for ref in claim.get("evidenceIds") or [] if ref in kind_by_id]
        kinds = {kind_by_id[ref] for ref in refs}
        rows.append({
            "claimId": claim.get("claimId"),
            "section": claim.get("section"),
            "modelType": claim.get("modelType"),
            "evidenceIds": refs,
            # ノウハウ（正規文書ではない）だけが根拠なら参考扱い
            "support": "reference_only" if kinds and kinds <= {"knowhow"} else "supported",
        })
    return rows


def response_type(*, evidence_count: int, supported_count: int, unsupported_count: int,
                  unknown_count: int, verification_status: str) -> str:
    """R1: 裏付けのある主張が 0 件なら not_found、欠けがあれば partial、なければ answer。"""
    if evidence_count == 0 or supported_count == 0:
        return "not_found"
    if unsupported_count or unknown_count or verification_status != "complete":
        return "partial"
    return "answer"


def build_contract(*, evidence: list, evidence_summary: list, claims: list,
                   unsupported_count: int, unknown_points: list, verification_status: str,
                   risk: str, domain: str, contacts: dict) -> dict:
    """`research` に足す契約の項目（R1〜R5）を返す。"""
    evidence_rows = contract_evidence(evidence, evidence_summary)
    claim_rows = contract_claims(claims, evidence_rows)
    supported_count = len(claim_rows)
    kinds = {row["sourceKind"] for row in evidence_rows}
    contact = (contacts or {}).get(domain)
    return {
        "contractVersion": CONTRACT_VERSION,
        "responseType": response_type(
            evidence_count=len(evidence_rows), supported_count=supported_count,
            unsupported_count=unsupported_count,
            unknown_count=len([p for p in unknown_points or [] if isinstance(p, str) and p.strip()]),
            verification_status=verification_status,
        ),
        "claimSupport": claim_rows,
        "evidence": evidence_rows,
        "flags": {
            "insufficientEvidence": supported_count == 0,
            "knowhowIncluded": "knowhow" in kinds,
            "lawUnverified": domain == "legal" and "law" not in kinds,
        },
        "escalation": {
            "required": risk == "high",
            "domain": domain,
            "contact": contact or None,
            "configured": bool(contact),
        },
    }
