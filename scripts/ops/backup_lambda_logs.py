#!/usr/bin/env python3
"""Lambda のログのうち、Firehose のバックアップを始める前の分を、保管用バケットへ 1 回だけ書き出す（2026-12-14）。

Firehose（chat-archive-template.yaml の LambdaLogBackup）は、サブスクリプションを作った後のログしか送らない。
それより前に CloudWatch Logs に残っている分を、同じ置き場所の backfill/ に書く。

- 読む範囲: ロググループの最初から、サブスクリプション（eleknowledge-log-backup）を作った時刻の直前まで。
  取り込みの遅れで、境目の数秒のイベントが両方に入ることがある。重なりはイベントの id で見分けられる
- 書く形: Firehose が書くものと同じ形（CloudWatch Logs のサブスクリプションの 1 件 = JSON 1 行。
  logEvents に id・timestamp・message）。目印に "backfill": true を足す。gzip で圧縮する
- 置き場所: s3://<bucket>/logs/lambda/<関数名>/backfill/YYYY/MM/DD/<関数名>-YYYY-MM-DD.json.gz（UTC の日ごと）
- 既にあるキーには書かない（上書きしない）。やり直しても同じ日の分は飛ばす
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


def read_events(logs, group: str, end_ms: int) -> Iterator[dict[str, Any]]:
    """end_ms より前のイベントを古い順に返す。FilterLogEvents の endTime はその時刻を含むので 1 引く。"""
    paginator = logs.get_paginator("filter_log_events")
    for page in paginator.paginate(logGroupName=group, startTime=0, endTime=end_ms - 1):
        for e in page.get("events", []):
            yield e


def day_of(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


def object_key(function_name: str, day: str) -> str:
    y, m, d = day.split("-")
    return f"logs/lambda/{function_name}/backfill/{y}/{m}/{d}/{function_name}-{day}.json.gz"


def build_objects(group: str, function_name: str, events: Iterable[Mapping[str, Any]]) -> dict[str, tuple[int, bytes]]:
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
        out[object_key(function_name, day)] = (count, gzip.compress(("\n".join(lines) + "\n").encode("utf-8")))
    return out


def key_exists(s3, bucket: str, key: str) -> bool:
    from botocore.exceptions import ClientError
    try:
        s3.head_object(Bucket=bucket, Key=key)
        return True
    except ClientError as err:
        if err.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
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
        end_ms = subscription_start_ms(logs, group)
        objects = build_objects(group, function_name, read_events(logs, group, end_ms))
        out(f"{group}: サブスクリプションの開始 {datetime.fromtimestamp(end_ms / 1000, tz=timezone.utc).isoformat()} より前 / {len(objects)} 日分")
        for key, (count, body) in objects.items():
            totals["events"] += count
            if key_exists(s3, bucket, key):
                totals["skipped"] += 1
                out(f"  skip（既にある）: {key}")
                continue
            if dry_run:
                out(f"  would write: {key}（{count} 件）")
                continue
            s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/gzip")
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
