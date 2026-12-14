#!/usr/bin/env python3
"""Lambda のログのうち、Firehose のバックアップを始める前の分を、保管用バケットへ 1 回だけ書き出す（2026-12-14）。

Firehose（chat-archive-template.yaml の LambdaLogBackup）は、サブスクリプションを作った後のログしか送らない。
それより前に CloudWatch Logs に残っている分を、同じ置き場所の backfill/ に書く。

- 読む範囲: CloudWatch Logs が受け取った時刻（ingestionTime）が、サブスクリプション（eleknowledge-log-backup）を
  作った時刻より前のイベント。サブスクリプションは作った後に受け取ったイベントだけを送るので、境目はイベントの時刻
  （timestamp）ではなく受け取った時刻で切る。イベントの時刻は受け取った時刻より前なので、読む範囲は作った時刻に
  余裕（BOUNDARY_SLACK_MS）を足したところまでとし、その中から受け取った時刻で選ぶ
- 書く形: Firehose が書くものと同じ形（CloudWatch Logs のサブスクリプションの 1 件 = JSON 1 行。
  logEvents に id・timestamp・message）。目印に "backfill": true を足す。gzip で圧縮する
- 置き場所: s3://<bucket>/logs/lambda/<関数名>/backfill/<サブスクリプションを作った時刻>/YYYY/MM/DD/<関数名>-YYYY-MM-DD.json.gz
  （UTC の日ごと）。サブスクリプションを作り直すと別のフォルダになり、止めていた間の分も拾える（前の分と重なった
  イベントは id で見分ける）
- 既にあるキーには書かない（上書きしない）。同じサブスクリプションで流し直すと、書いた日は飛ばす。
  同時に 2 つ流しても上書きしないよう、S3 には「無い時だけ書く」（IfNoneMatch）で書く
- ログの本文は画面に出さない（件数とキーだけ）

使い方:
  AWS_PROFILE=<profile> python scripts/ops/backup_lambda_logs.py --env dev --dry-run
  AWS_PROFILE=<profile> python scripts/ops/backup_lambda_logs.py --env dev
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any, Iterable, Iterator, Mapping

FUNCTION_NAMES = ["rag-{env}", "rag-stream-{env}"]
SUBSCRIPTION_FILTER_NAME = "eleknowledge-log-backup"
ARCHIVE_STACK = "eleknowledge-chat-archive-{env}"
BOUNDARY_SLACK_MS = 60 * 60 * 1000  # イベントの時刻が受け取った時刻より遅れて見える分の余裕（読むだけ。選ぶのは ingestionTime）
EVENTS_PER_RECORD = 1000  # 1 行（1 件）に入れるイベントの数の上限。読む側で 1 行が大きくなりすぎないように


class BackfillError(Exception):
    """続けられない状態（利用者に伝えてよい固定文だけを入れる）。"""


def subscription_start_ms(logs, group: str) -> int:
    """バックアップのサブスクリプションを作った時刻（ミリ秒）。無ければ止める（境目が決まらないため）。"""
    resp = logs.describe_subscription_filters(logGroupName=group, filterNamePrefix=SUBSCRIPTION_FILTER_NAME)
    for f in resp.get("subscriptionFilters", []):
        if f.get("filterName") == SUBSCRIPTION_FILTER_NAME and isinstance(f.get("creationTime"), int):
            return f["creationTime"]
    raise BackfillError(f"{group} にバックアップのサブスクリプションがありません。先にスタックを配備してください。")


def read_events(logs, group: str, subscribed_ms: int) -> Iterator[dict[str, Any]]:
    """サブスクリプションを作る前に受け取った（ingestionTime < subscribed_ms）イベントを返す。

    FilterLogEvents はイベントの時刻（timestamp）でしか絞れないので、余裕を足した範囲を読んでから選ぶ。
    """
    paginator = logs.get_paginator("filter_log_events")
    for page in paginator.paginate(logGroupName=group, startTime=0, endTime=subscribed_ms + BOUNDARY_SLACK_MS):
        for e in page.get("events", []):
            ingested = e.get("ingestionTime")
            if isinstance(ingested, int) and ingested < subscribed_ms:
                yield e


def day_of(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


def object_key(function_name: str, subscribed_ms: int, day: str) -> str:
    y, m, d = day.split("-")
    return f"logs/lambda/{function_name}/backfill/{subscribed_ms}/{y}/{m}/{d}/{function_name}-{day}.json.gz"


def build_objects(group: str, function_name: str, subscribed_ms: int,
                  events: Iterable[Mapping[str, Any]]) -> dict[str, tuple[int, bytes]]:
    """UTC の日ごとに、{キー: (イベント数, gzip の中身)} を作る。1 行は 1 つのログストリームのイベントの塊。"""
    by_day: dict[str, dict[str, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    for e in events:
        ts = e.get("timestamp")
        if not isinstance(ts, int):
            continue
        by_day[day_of(ts)][str(e.get("logStreamName", ""))].append(
            {"id": e.get("eventId"), "timestamp": ts, "message": e.get("message", "")}
        )
    out: dict[str, tuple[int, bytes]] = {}
    for day in sorted(by_day):
        lines: list[str] = []
        count = 0
        for stream in sorted(by_day[day]):
            items = sorted(by_day[day][stream], key=lambda x: x["timestamp"])
            for i in range(0, len(items), EVENTS_PER_RECORD):
                chunk = items[i:i + EVENTS_PER_RECORD]
                count += len(chunk)
                lines.append(json.dumps({
                    "messageType": "DATA_MESSAGE",
                    "logGroup": group,
                    "logStream": stream,
                    "subscriptionFilters": [],
                    "backfill": True,
                    "logEvents": chunk,
                }, ensure_ascii=False))
        out[object_key(function_name, subscribed_ms, day)] = (count, gzip.compress(("\n".join(lines) + "\n").encode("utf-8")))
    return out


def _error_code(err) -> str:
    return str(err.response.get("Error", {}).get("Code", ""))


def put_if_absent(s3, bucket: str, key: str, body: bytes) -> bool:
    """キーが無い時だけ書く。既にあれば（同時に流した別の実行が先に書いた時も）False。"""
    from botocore.exceptions import ClientError
    try:
        s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/gzip", IfNoneMatch="*")
        return True
    except ClientError as err:
        if _error_code(err) in ("PreconditionFailed", "412", "ConditionalRequestConflict", "409"):
            return False
        raise


def key_exists(s3, bucket: str, key: str) -> bool:
    from botocore.exceptions import ClientError
    try:
        s3.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as err:
        if _error_code(err) in ("404", "NoSuchKey", "NotFound"):
            return False
        raise


def archive_bucket(cfn, env: str) -> str:
    stack = ARCHIVE_STACK.format(env=env)
    outputs = cfn.describe_stacks(StackName=stack)["Stacks"][0].get("Outputs", [])
    for o in outputs:
        if o.get("OutputKey") == "ArchiveBucketName":
            return o["OutputValue"]
    raise BackfillError(f"スタック {stack} に ArchiveBucketName の出力がありません。")


def run(env: str, logs, s3, bucket: str, dry_run: bool, out=print) -> dict[str, int]:
    totals = {"events": 0, "written": 0, "skipped": 0}
    for name in FUNCTION_NAMES:
        function_name = name.format(env=env)
        group = f"/aws/lambda/{function_name}"
        subscribed_ms = subscription_start_ms(logs, group)
        objects = build_objects(group, function_name, subscribed_ms, read_events(logs, group, subscribed_ms))
        started = datetime.fromtimestamp(subscribed_ms / 1000, tz=timezone.utc).isoformat()
        out(f"{group}: サブスクリプションの開始 {started} より前に受け取った分 / {len(objects)} 日分")
        for key, (count, body) in objects.items():
            totals["events"] += count
            if key_exists(s3, bucket, key):
                totals["skipped"] += 1
                out(f"  skip（既にある）: {key}")
                continue
            if dry_run:
                out(f"  would write: {key}（{count} 件）")
                continue
            if not put_if_absent(s3, bucket, key, body):
                totals["skipped"] += 1
                out(f"  skip（同時に書かれた）: {key}")
                continue
            totals["written"] += 1
            out(f"  wrote: {key}（{count} 件）")
    out(f"done: events={totals['events']} written={totals['written']} skipped={totals['skipped']}" + ("（dry-run）" if dry_run else ""))
    return totals


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--env", default="dev")
    p.add_argument("--region", default="ap-northeast-1")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args(argv)

    import boto3
    session = boto3.Session(region_name=a.region)
    try:
        bucket = archive_bucket(session.client("cloudformation"), a.env)
        run(a.env, session.client("logs"), session.client("s3"), bucket, a.dry_run)
    except BackfillError as err:
        print(f"中止: {err}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
