"""根拠の断片の短期保存と、会話の続きでの再利用（docs/api/rag-research.md S1〜S7・E1〜E8）。

置き場は research スタックの専用 S3（KMS 暗号化・期限付き）。chatlogs には入れない（設計 §11.4）。
キーはジョブ行の userId（受付で JWT の sub から取ったもの）とセッションから作るので、他人の根拠は読めない。
既定は保存しない（RESEARCH_EVIDENCE_STORE=off）。ログに本文・検索語は出さない。
"""

import json
import os
import time
from datetime import datetime, timedelta, timezone

import research_worker_common as common

MODE_ENV = "RESEARCH_EVIDENCE_STORE"
BUCKET_ENV = "RESEARCH_EVIDENCE_BUCKET"
RETENTION_ENV = "RESEARCH_EVIDENCE_RETENTION_DAYS"
DEFAULT_RETENTION_DAYS = 7
MAX_RETENTION_DAYS = 30
MAX_PREVIOUS_ROUNDS = 2
MAX_PREVIOUS_EVIDENCE = 10
MAX_SESSION_ITEMS = 300
OBJECT_VERSION = 1


def config():
    """(有効か, バケット, 保存日数)。バケットが無ければ無効。"""
    mode = os.environ.get(MODE_ENV, "off").strip().lower()
    bucket = os.environ.get(BUCKET_ENV, "").strip()
    try:
        days = int(os.environ.get(RETENTION_ENV, DEFAULT_RETENTION_DAYS))
    except (TypeError, ValueError):
        days = DEFAULT_RETENTION_DAYS
    days = min(max(days, 1), MAX_RETENTION_DAYS)
    return (mode == "on" and bool(bucket)), bucket, days


def object_key(user_id, session_id, job_id):
    for value in (user_id, session_id, job_id):
        if not isinstance(value, str) or not value or "/" in value or len(value) > 200:
            raise ValueError("invalid evidence key part")
    return f"evidence/{user_id}/{session_id}/{job_id}.json"


def _iso(value):
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_iso(value):
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None


def stored_rows(evidence, used_ids):
    """S3: 採用した主張が引いた根拠だけを、保存する形にする。"""
    rows = []
    for item in evidence:
        if item["id"] not in used_ids:
            continue
        metadata = item.get("metadata") or {}
        rows.append({
            "id": item["id"], "sourceKind": item.get("sourceKind", "document"), "uri": item["uri"],
            "documentName": common.document_name(item), "page": common.page_of(metadata),
            "modelType": metadata.get("model_type"), "category": metadata.get("category"),
            "version": item.get("version"), "textHash": item.get("textHash"), "text": item.get("text"),
            "law": item.get("law"), "knowhow": item.get("knowhow"),
            # 機種・ページの照合を前の回でもやり直せるよう、検索結果のメタデータの必要な部分だけ持つ
            "metadata": {key: metadata[key] for key in common.STORED_METADATA_KEYS if key in metadata},
        })
    return rows


def save(s3, bucket, *, user_id, session_id, job_id, evidence, used_ids, filters, sources, now, days):
    """S3・S4: 保存して期限（ISO 文字列）を返す。保存するものがなければ None。"""
    rows = stored_rows(evidence, used_ids)
    if not rows:
        return None
    expires = now + timedelta(days=days)
    body = {
        "version": OBJECT_VERSION, "jobId": job_id, "sessionId": session_id,
        "createdAt": _iso(now), "expiresAt": _iso(expires),
        "filters": {key: value for key, value in (filters or {}).items() if key in ("category", "modelType")},
        "sources": list(sources or []), "evidence": rows,
    }
    # 暗号化はバケットの既定（スタックの KMS 鍵）。ここで SSE を指定すると AWS 管理の鍵に変わるので指定しない。
    s3.put_object(
        Bucket=bucket, Key=object_key(user_id, session_id, job_id),
        Body=json.dumps(body, ensure_ascii=False, default=str).encode("utf-8"),
        ContentType="application/json",
    )
    return _iso(expires)


def _ttl_alive(item, now_epoch):
    """TTL が切れて物理削除を待っている行は無いものとする（通常チャットの履歴と同じ。ttl が無い行は有効）。"""
    ttl = item.get("ttl")
    return ttl is None or int(ttl) > now_epoch


def session_items(chatlogs, session_id):
    """同じ会話の行（必要な属性だけ）。会話は短いので上限付きで全部読む。TTL 切れの行は除く。"""
    items, start = [], None
    now_epoch = int(time.time())
    while len(items) < MAX_SESSION_ITEMS:
        kwargs = {
            "KeyConditionExpression": "sessionId = :sid",
            "ExpressionAttributeValues": {":sid": session_id},
            "ProjectionExpression": "messageId, userId, #role, #ts, #del, researchJobId, responseType, "
                                    "evidenceStored, evidenceExpiresAt, content, #ttl",
            "ExpressionAttributeNames": {"#role": "role", "#ts": "timestamp", "#del": "deleted", "#ttl": "ttl"},
        }
        if start:
            kwargs["ExclusiveStartKey"] = start
        response = chatlogs.query(**kwargs)
        items.extend(item for item in (response.get("Items") or []) if _ttl_alive(item, now_epoch))
        start = response.get("LastEvaluatedKey")
        if not start:
            break
    return items


def previous_rounds(items, job, now):
    """E1: 同じ利用者・同じ会話の、削除されていない、根拠を保存した前の回（新しい順に最大 2 回）。"""
    rounds = []
    for item in items:
        expires = _parse_iso(item.get("evidenceExpiresAt"))
        if (
            item.get("role") == "assistant" and item.get("userId") == job["userId"]
            and not item.get("deleted") and item.get("responseType") == "research"
            and item.get("evidenceStored") is True and item.get("researchJobId")
            and item.get("researchJobId") != job["jobId"]
            and expires is not None and expires > now
        ):
            rounds.append(item)
    rounds.sort(key=lambda item: str(item.get("timestamp") or ""), reverse=True)
    return rounds[:MAX_PREVIOUS_ROUNDS]


def previous_question(items, job):
    """E8: 直前のじっくりの質問 1 件（今回の質問は除く）。回答は渡さない。"""
    questions = [
        item for item in items
        if item.get("role") == "user" and item.get("userId") == job["userId"] and not item.get("deleted")
        and item.get("researchJobId") and item.get("researchJobId") != job["jobId"]
        and item.get("messageId") != job.get("userMessageId") and isinstance(item.get("content"), str)
    ]
    if not questions:
        return None
    latest = max(questions, key=lambda item: str(item.get("timestamp") or ""))
    return latest["content"][:500]


def load_previous(s3, bucket, rounds, job, now):
    """E1: 前の回の根拠（期限内）を読む。読めない回は飛ばす。"""
    loaded = []
    for item in rounds:
        try:
            response = s3.get_object(Bucket=bucket, Key=object_key(job["userId"], job["sessionId"],
                                                                   item["researchJobId"]))
            body = json.loads(response["Body"].read(2 * 1024 * 1024))
        except Exception as error:  # noqa: BLE001 - 前の回の根拠が無くても検索だけで答える
            print(f"[research] previous_evidence_unavailable error_type={type(error).__name__}")
            continue
        expires = _parse_iso(body.get("expiresAt")) if isinstance(body, dict) else None
        if not isinstance(body, dict) or expires is None or expires <= now:
            continue
        for row in body.get("evidence") or []:
            if isinstance(row, dict) and isinstance(row.get("text"), str) and row.get("uri"):
                loaded.append(row)
    return loaded


def location_key(row):
    """E4: 同じ箇所の判定。資料は URI とページ、法令は条文の出典 URL、ノウハウはカード ID。"""
    kind = row.get("sourceKind", "document")
    if kind == "knowhow":
        return ("knowhow", (row.get("knowhow") or {}).get("knowledgeId") or row.get("uri"))
    if kind == "law":
        return ("law", row.get("uri"))
    page = row.get("page")
    if page is None:
        page = common.page_of(row.get("metadata") or {})
    return ("document", row.get("uri"), str(page) if page is not None else None)


def select_previous(rows, current, *, sources, filters, model_matches, stats):
    """E3・E4: 条件に合わない前の回の根拠と、今回と同じ箇所の前の回の根拠を外す。"""
    current_locations = {location_key({**item, "page": common.page_of(item.get("metadata") or {})})
                         for item in current}
    model_type = (filters or {}).get("modelType")
    category = (filters or {}).get("category")
    categories = set(category if isinstance(category, list) else [category]) if category else None
    kept, seen = [], set()
    for row in rows:
        kind = row.get("sourceKind", "document")
        metadata = row.get("metadata") or {}
        # ノウハウは再利用しない。保存した版には今の公開状態（撤回・差し替え・読者）を照合する材料
        # （manifest と照らす本文の sha256）が無く、撤回したカードを次の回で使うおそれがある
        # （設計 §11.13「撤回・修正されたカードは、次の回答から使わない」）
        if kind not in sources or kind == "knowhow":
            stats["droppedByCondition"] += 1
            continue
        if kind == "document" and model_type and not common.is_common_model(metadata.get("model_type")) \
                and not model_matches(metadata, model_type):
            stats["droppedByCondition"] += 1
            continue
        if kind == "document" and categories and metadata.get("category") not in categories:
            stats["droppedByCondition"] += 1
            continue
        location = location_key(row)
        if location in current_locations:
            stats["droppedByHash"] += 1
            continue
        if location in seen:
            continue
        seen.add(location)
        kept.append(row)
        if len(kept) == MAX_PREVIOUS_EVIDENCE:
            break
    stats["used"] = len(kept)
    return kept


def as_evidence(rows, start_index):
    """E5: 前の回の根拠を、今回の根拠と同じ形（round=previous）にする。"""
    evidence = []
    for offset, row in enumerate(rows):
        metadata = dict(row.get("metadata") or {})
        kind = row.get("sourceKind", "document")
        item = {
            "id": f"E{start_index + offset}", "uri": row["uri"], "text": row["text"][:common.MAX_EVIDENCE_CHARS],
            "score": 0.0, "metadata": metadata, "sourceKind": kind, "round": "previous",
            "textHash": row.get("textHash"), "version": row.get("version"),
            "common": kind != "document" or common.is_common_model(metadata.get("model_type")),
        }
        if kind == "law" and isinstance(row.get("law"), dict):
            item.update(law=row["law"], label=row.get("documentName") or row["uri"])
        if kind == "knowhow" and isinstance(row.get("knowhow"), dict):
            item.update(knowhow=row["knowhow"], label=row.get("documentName") or row["uri"])
        evidence.append(item)
    return evidence


def clarified_question(items, job, current):
    """E9: 直前の回答が聞き返しなら、聞き返しの前の質問と今回の返事を合わせた質問にする（1 回分だけ）。"""
    rows = sorted(
        (item for item in items if item.get("userId") == job["userId"] and not item.get("deleted")),
        key=lambda item: str(item.get("timestamp") or ""),
    )
    positions = [index for index, item in enumerate(rows) if item.get("messageId") == job.get("userMessageId")]
    if not positions or positions[0] < 2:
        return current
    before, original = rows[positions[0] - 1], rows[positions[0] - 2]
    if (
        before.get("role") != "assistant" or before.get("responseType") != "clarify"
        or original.get("role") != "user" or not isinstance(original.get("content"), str)
        or not original["content"].strip()
    ):
        return current
    return f"{original['content'].strip()[:1500]}\n（聞き返しへの返事）{current}"


def recent_turns(items, job, limit=2):
    """F1: 今回の質問より前の、同じ会話の直前の往復（モードを問わない。削除された行は使わない）。"""
    rows = sorted(
        (item for item in items if item.get("userId") == job["userId"] and not item.get("deleted")),
        key=lambda item: str(item.get("timestamp") or ""),
    )
    end = next((index for index, item in enumerate(rows) if item.get("messageId") == job.get("userMessageId")),
               len(rows))
    turns = []
    for index, item in enumerate(rows[:end]):
        if item.get("role") != "user" or not isinstance(item.get("content"), str):
            continue
        answer = rows[index + 1] if index + 1 < end and rows[index + 1].get("role") == "assistant" else None
        turns.append({"question": item["content"],
                      "answer": answer.get("content") if answer and isinstance(answer.get("content"), str) else None})
    return turns[-limit:]
