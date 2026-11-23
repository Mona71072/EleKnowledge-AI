"""会話の削除で根拠の断片を消す Lambda（docs/api/rag-research.md S5）。

chat-management の会話削除は chatlogs の行に `deleted=true` を付ける（論理削除）。
- chatlogs に Stream がある環境: `deleted=true` になった assistant の行のうち `researchJobId` を持つものについて、
  その回の根拠のオブジェクトを消す。失敗したレコードは部分失敗として返し、再試行させる。
- Stream が無い環境（itai の chatlogs-itai、2026-11-13 実査）: 定期実行で保存先を見回り、回答の行が削除済み・
  存在しない・別の利用者の回を消す。保存から回答の行の書き込みまでの間に消さないよう、新しいオブジェクトは飛ばす。
根拠の本文は読まない。ログに本文・識別子は出さない。
"""

import os
from datetime import datetime, timedelta, timezone

import boto3

import research_evidence_store as evidence_store

SWEEP_MIN_AGE = timedelta(minutes=10)
SWEEP_MAX_OBJECTS = 1000
_clients = {}


def _client(name="s3"):
    if name not in _clients:
        region = os.environ.get("AWS_REGION", "ap-northeast-1")
        _clients[name] = (boto3.resource("dynamodb", region_name=region).Table(os.environ["CHATLOGS_TABLE"])
                          if name == "chatlogs" else boto3.client("s3", region_name=region))
    return _clients[name]


def parse_key(key):
    """evidence/<userId>/<sessionId>/<jobId>.json を分ける。形が違えば None。"""
    parts = key.split("/") if isinstance(key, str) else []
    if len(parts) != 4 or parts[0] != "evidence" or not parts[3].endswith(".json"):
        return None
    user_id, session_id, job_id = parts[1], parts[2], parts[3][:-5]
    return (user_id, session_id, job_id) if user_id and session_id and job_id else None


def sweep(s3, chatlogs, bucket, now=None):
    """S5（Stream が無い環境）: 回答の行が削除済み・存在しない・別の利用者の回の根拠を消す。"""
    now = now or datetime.now(timezone.utc)
    checked = deleted = 0
    token = None
    while checked < SWEEP_MAX_OBJECTS:
        kwargs = {"Bucket": bucket, "Prefix": "evidence/", "MaxKeys": 200}
        if token:
            kwargs["ContinuationToken"] = token
        page = s3.list_objects_v2(**kwargs)
        for item in page.get("Contents") or []:
            checked += 1
            parsed = parse_key(item.get("Key"))
            modified = item.get("LastModified")
            if parsed is None or (modified is not None and now - modified < SWEEP_MIN_AGE):
                continue
            user_id, session_id, job_id = parsed
            row = answer_row(chatlogs, session_id, job_id)
            if not row or row.get("deleted") or row.get("userId") != user_id:
                s3.delete_object(Bucket=bucket, Key=item["Key"])
                deleted += 1
        token = page.get("NextContinuationToken")
        if not token:
            break
    print(f"[research] evidence_sweep checked={checked} deleted={deleted}")
    return {"checked": checked, "deleted": deleted}


def answer_row(chatlogs, session_id, job_id):
    """F21: その回の回答の行。ID は新旧で違う（`<質問の ID>_research` / `research-<jobId>`）ので researchJobId で探す。"""
    start = None
    while True:
        kwargs = {
            "KeyConditionExpression": "sessionId = :sid",
            "FilterExpression": "researchJobId = :job AND #role = :assistant",
            "ExpressionAttributeValues": {":sid": session_id, ":job": job_id, ":assistant": "assistant"},
            "ExpressionAttributeNames": {"#role": "role", "#del": "deleted"},
            "ProjectionExpression": "userId, #del",
        }
        if start:
            kwargs["ExclusiveStartKey"] = start
        response = chatlogs.query(**kwargs)
        items = response.get("Items") or []
        if items:
            return items[0]
        start = response.get("LastEvaluatedKey")
        if not start:
            return None


def _value(image, key, kind):
    attribute = (image or {}).get(key) or {}
    return attribute.get(kind)


def target_key(record):
    """消すべきオブジェクトのキー。対象外のレコードは None。"""
    if record.get("eventName") not in ("MODIFY", "INSERT"):
        return None
    image = ((record.get("dynamodb") or {}).get("NewImage")) or {}
    if _value(image, "deleted", "BOOL") is not True or _value(image, "role", "S") != "assistant":
        return None
    job_id = _value(image, "researchJobId", "S")
    user_id = _value(image, "userId", "S")
    session_id = _value(image, "sessionId", "S")
    if not (job_id and user_id and session_id):
        return None
    try:
        return evidence_store.object_key(user_id, session_id, job_id)
    except ValueError:
        return None


def lambda_handler(event, context, s3=None, chatlogs=None):
    bucket = os.environ.get(evidence_store.BUCKET_ENV, "").strip()
    if not isinstance(event, dict) or "Records" not in event:
        if not bucket:
            return {"checked": 0, "deleted": 0}
        return sweep(s3 or _client(), chatlogs or _client("chatlogs"), bucket)
    failures = []
    deleted = 0
    for record in (event or {}).get("Records") or []:
        key = target_key(record)
        if key is None or not bucket:
            continue
        try:
            (s3 or _client()).delete_object(Bucket=bucket, Key=key)
            deleted += 1
        except Exception as error:  # noqa: BLE001 - そのレコードだけ再試行させる
            print(f"[research] evidence_cleanup_failed error_type={type(error).__name__}")
            sequence = ((record.get("dynamodb") or {}).get("SequenceNumber"))
            if sequence:
                failures.append({"itemIdentifier": sequence})
    print(f"[research] evidence_cleanup deleted={deleted} failed={len(failures)}")
    return {"batchItemFailures": failures}
