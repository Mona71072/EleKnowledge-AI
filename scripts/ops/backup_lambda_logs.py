#!/usr/bin/env python3
"""Lambda のログを、CloudWatch Logs から保管用バケットへ書き出す（2026-12-14）。

Firehose（chat-archive-template.yaml の LambdaLogBackup）は、サブスクリプションを作った後に受け取ったログしか送らない。
このスクリプトは次の 2 つに使う。どちらも、Firehose と同じ置き場所の backfill/ に書く。

1. 既定: サブスクリプションを作る前の分を 1 回だけ書き出す
2. 取り直し（--ingested-from / --ingested-to）: S3 に書けない障害で Firehose が配信をあきらめた区間を、
   CloudWatch Logs に残っているうちに取り直す（Firehose は最大 24 時間やり直した後に捨てる）

- 選び方: CloudWatch Logs が受け取った時刻（ingestionTime）で選ぶ。サブスクリプションは作った後に受け取ったイベント
  だけを送るので、境目はイベントの時刻（timestamp）ではなく受け取った時刻で切る。作った時刻ちょうどに受け取った
  イベントは、Firehose に届いたか公開の仕様で確かめられないので、書き出しにも含める（重なりはイベントの id で見分ける）
- 読む範囲: FilterLogEvents はイベントの時刻でしか絞れない。CloudWatch Logs は 14 日前から 2 時間先までの時刻を
  受け付けるので、受け取った時刻の範囲に、その分の余裕を足して読んでから選ぶ
- 書く形: Firehose が書くものと同じ形（CloudWatch Logs のサブスクリプションの 1 件 = JSON 1 行。
  logEvents に id・timestamp・message）。目印に "backfill": true を足す。gzip で圧縮する
- 置き場所: s3://<bucket>/logs/lambda/<関数名>/backfill/<区間>/YYYY/MM/DD/<関数名>-YYYY-MM-DD.json.gz
  （イベントの時刻の UTC の日ごと）。<区間> は、既定ならサブスクリプションを作った時刻（ミリ秒）、取り直しなら
  recover-<開始>-<終わり>（ミリ秒）。サブスクリプションを作り直すと別のフォルダになり、止めていた間の分も拾える
  （前の分と重なったイベントは id で見分ける）
- 既にあるキーには書かない（上書きしない）。同じサブスクリプションで流し直すと、書いた日は飛ばす。
  同時に 2 つ流しても上書きしないよう、S3 には「無い時だけ書く」（IfNoneMatch）で書く
- ログの本文は画面に出さない（件数とキーだけ）

使い方:
  AWS_PROFILE=<profile> python scripts/ops/backup_lambda_logs.py --env dev --dry-run
  AWS_PROFILE=<profile> python scripts/ops/backup_lambda_logs.py --env dev
  # 取り直し（受け取った時刻の区間。UTC の ISO 8601。両端を含む）
  AWS_PROFILE=<profile> python scripts/ops/backup_lambda_logs.py --env dev \
      --ingested-from 2026-12-20T00:00:00Z --ingested-to 2026-12-21T06:00:00Z --dry-run
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Iterator, Mapping

FUNCTION_NAMES = ["rag-{env}", "rag-stream-{env}"]
SUBSCRIPTION_FILTER_NAME = "eleknowledge-log-backup"
ARCHIVE_STACK = "eleknowledge-chat-archive-{env}"
# 受け取った時刻の範囲から、読むイベントの時刻の範囲を広げる余裕（読むだけ。選ぶのは ingestionTime）。
# CloudWatch Logs（PutLogEvents）は 14 日前から 2 時間先までの時刻を受け付ける
PAST_SLACK_MS = 14 * 24 * 60 * 60 * 1000
FUTURE_SLACK_MS = 3 * 60 * 60 * 1000
# 受け取った直後のイベントは FilterLogEvents に出ないことがある。区間の終わりからこの時間がたつまでは流させない
SETTLE_MS = 15 * 60 * 1000
UTC_TIME_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+00:00)")
CONFLICT_RETRIES = 3  # S3 の 409（条件付きの書込みの衝突）をやり直す回数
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


def read_events(logs, group: str, ingested_from: int | None, ingested_to: int) -> Iterator[dict[str, Any]]:
    """受け取った時刻が ingested_from 以上・ingested_to 以下のイベントを返す（ingested_from が None なら最初から）。

    FilterLogEvents はイベントの時刻（timestamp）でしか絞れないので、余裕を足した範囲を読んでから選ぶ。
    """
    start = 0 if ingested_from is None else max(0, ingested_from - PAST_SLACK_MS)
    paginator = logs.get_paginator("filter_log_events")
    for page in paginator.paginate(logGroupName=group, startTime=start, endTime=ingested_to + FUTURE_SLACK_MS):
        for e in page.get("events", []):
            ingested = e.get("ingestionTime")
            if not isinstance(ingested, int) or ingested > ingested_to:
                continue
            if ingested_from is not None and ingested < ingested_from:
                continue
            yield e


def day_of(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")


def object_key(function_name: str, window: str, day: str) -> str:
    y, m, d = day.split("-")
    return f"logs/lambda/{function_name}/backfill/{window}/{y}/{m}/{d}/{function_name}-{day}.json.gz"


def build_objects(group: str, function_name: str, window: str,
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
        out[object_key(function_name, window, day)] = (count, gzip.compress(("\n".join(lines) + "\n").encode("utf-8")))
    return out


def _error_code(err) -> str:
    return str(err.response.get("Error", {}).get("Code", ""))


def put_if_absent(s3, bucket: str, key: str, body: bytes) -> bool:
    """キーが無い時だけ書く。既にあれば（同時に流した別の実行が先に書いた時も。412）False。

    409（同じキーへの書込み・削除と衝突した。キーがあるとは限らない）は、同じ条件でやり直す。
    やり直しを使い切ったら例外のまま返す（書けたことにしない）。
    """
    from botocore.exceptions import ClientError
    for attempt in range(CONFLICT_RETRIES + 1):
        try:
            s3.put_object(Bucket=bucket, Key=key, Body=body, ContentType="application/gzip", IfNoneMatch="*")
            return True
        except ClientError as err:
            code = _error_code(err)
            if code in ("PreconditionFailed", "412"):
                return False
            if code in ("ConditionalRequestConflict", "409") and attempt < CONFLICT_RETRIES:
                continue
            raise
    raise AssertionError("unreachable")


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


def _iso(ms: int) -> str:
    """表示する時刻。--ingested-from / --ingested-to にそのまま渡せる形（ミリ秒まで・末尾 Z）にそろえる。"""
    dt = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=ms)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_utc_ms(value: str) -> int:
    """UTC の ISO 8601（末尾 Z か +00:00）をミリ秒にする。時差の無い書き方は受け付けない（取り違えを防ぐ）。"""
    # 受け付けるのは 1 つの形だけ（区切りの T、小数はミリ秒まで、UTC）。fromisoformat は 7 桁目より先を黙って落とし、
    # カンマや空白の区切りも通すので、先に文字列のまま確かめる
    if not UTC_TIME_PATTERN.fullmatch(value):
        raise BackfillError(f"時刻は UTC・ミリ秒までの形で書いてください（例: 2026-12-20T00:00:00Z・2026-12-20T00:00:00.123Z）: {value}")
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as err:
        raise BackfillError(f"時刻の書き方が読めません: {value}（例: 2026-12-20T00:00:00Z）") from err
    if dt.tzinfo is None or dt.utcoffset() != timezone.utc.utcoffset(None):
        raise BackfillError(f"時刻は UTC で書いてください（末尾に Z）: {value}")
    if dt.microsecond % 1000:
        raise BackfillError(f"時刻はミリ秒までで書いてください: {value}")
    delta = dt - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def run(env: str, logs, s3, bucket: str, dry_run: bool, out=print,
        recover: tuple[int, int] | None = None, now_ms: int | None = None) -> dict[str, int]:
    """既定はサブスクリプションを作る前の分。recover=(開始, 終わり) なら、その区間に受け取った分（両端を含む）。

    区間の終わり（既定ならサブスクリプションを作った時刻）から 15 分（SETTLE_MS）たってからに限る。それより前は、
    受け取った直後のイベントが検索に出ないことがあり、流し直した時に増えると、書いた日を飛ばして取りこぼすため。
    """
    totals = {"events": 0, "written": 0, "skipped": 0}
    if recover is not None:
        if recover[0] > recover[1]:
            raise BackfillError("--ingested-from が --ingested-to より後です。")
    now = now_ms if now_ms is not None else int(datetime.now(timezone.utc).timestamp() * 1000)
    if recover is not None and recover[1] > now - SETTLE_MS:
        raise BackfillError("--ingested-to は 15 分以上前にしてください（受け取った直後のイベントは検索に出ないことがあり、"
                            "流し直した時に増えると、書いた日を飛ばして取りこぼすため）。")
    groups = [(name.format(env=env), f"/aws/lambda/{name.format(env=env)}") for name in FUNCTION_NAMES]
    subscribed: dict[str, int] = {}
    if recover is None:
        # 書き始める前に、全部のロググループのサブスクリプションを確かめる（途中で止まって一部だけ書かないように）
        for _, group in groups:
            subscribed[group] = subscription_start_ms(logs, group)
            if subscribed[group] > now - SETTLE_MS:
                raise BackfillError("サブスクリプションを作ってから 15 分以上たってから流してください"
                                    "（受け取った直後のイベントは検索に出ないことがあるため）。")
    for function_name, group in groups:
        if recover is None:
            subscribed_ms = subscribed[group]
            ingested_from, ingested_to, window = None, subscribed_ms, str(subscribed_ms)
            label = f"サブスクリプションの開始 {_iso(subscribed_ms)} まで（ちょうどを含む）に受け取った分"
        else:
            ingested_from, ingested_to = recover
            window = f"recover-{ingested_from}-{ingested_to}"
            label = f"{_iso(ingested_from)} から {_iso(ingested_to)} までに受け取った分（取り直し）"
        objects = build_objects(group, function_name, window, read_events(logs, group, ingested_from, ingested_to))
        out(f"{group}: {label} / {len(objects)} 日分")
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
    p.add_argument("--ingested-from", help="取り直す区間の始め（受け取った時刻。UTC の ISO 8601）")
    p.add_argument("--ingested-to", help="取り直す区間の終わり（受け取った時刻。UTC の ISO 8601。含む）")
    a = p.parse_args(argv)
    if (a.ingested_from is None) != (a.ingested_to is None):
        p.error("--ingested-from と --ingested-to は両方を指定する")

    import boto3
    session = boto3.Session(region_name=a.region)
    try:
        recover = None
        if a.ingested_from is not None:
            recover = (parse_utc_ms(a.ingested_from), parse_utc_ms(a.ingested_to))
        bucket = archive_bucket(session.client("cloudformation"), a.env)
        run(a.env, session.client("logs"), session.client("s3"), bucket, a.dry_run, recover=recover)
    except BackfillError as err:
        print(f"中止: {err}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
