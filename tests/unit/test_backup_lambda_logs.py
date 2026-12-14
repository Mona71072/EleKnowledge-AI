"""Lambda のログの書き出し（Firehose を始める前の分）: 範囲・置き場所・上書きしないこと・本文を画面に出さないこと。"""
import gzip
import importlib.util
import json
import os

import pytest
from botocore.exceptions import ClientError

BASE = os.path.join(os.path.dirname(__file__), "../..")
spec = importlib.util.spec_from_file_location(
    "backup_lambda_logs", os.path.normpath(os.path.join(BASE, "scripts/ops/backup_lambda_logs.py")))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 2026-12-13T23:59:59Z と 2026-12-14T00:00:01Z（UTC の日の境目をまたぐ）
TS_DAY1 = 1797206399000
TS_DAY2 = 1797206401000
SUB_START = 1797300000000
SECRET_LIKE = "本文はこの文字列（画面に出してはいけない）"


class FakePaginator:
    def __init__(self, logs):
        self.logs = logs

    def paginate(self, **kwargs):
        self.logs.paginate_calls.append(kwargs)
        events = self.logs.events_by_group.get(kwargs["logGroupName"], [])
        selected = [e for e in events if kwargs["startTime"] <= e["timestamp"] <= kwargs["endTime"]]
        selected.sort(key=lambda e: e["timestamp"])
        # 2 ページに分けて返す
        yield {"events": selected[:1]}
        yield {"events": selected[1:]}


class FakeLogs:
    def __init__(self, events_by_group, subscriptions):
        self.events_by_group = events_by_group
        self.subscriptions = subscriptions
        self.paginate_calls = []

    def describe_subscription_filters(self, logGroupName, filterNamePrefix):
        return {"subscriptionFilters": self.subscriptions.get(logGroupName, [])}

    def get_paginator(self, name):
        assert name == "filter_log_events"
        return FakePaginator(self)


class FakeS3:
    def __init__(self, existing=(), appears_before_put=()):
        self.objects = {k: b"old" for k in existing}
        self.puts = []
        # HeadObject の後・PutObject の前に、別の実行が書いたことにするキー
        self.appears_before_put = set(appears_before_put)

    def head_object(self, Bucket, Key):
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")
        return {}

    def put_object(self, Bucket, Key, Body, ContentType, IfNoneMatch=None):
        assert IfNoneMatch == "*", "無い時だけ書く条件を付ける"
        if Key in self.appears_before_put:
            self.objects[Key] = b"other-run"
        if Key in self.objects:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        self.objects[Key] = Body
        self.puts.append(Key)


def _sub(ts=SUB_START):
    return [{"filterName": mod.SUBSCRIPTION_FILTER_NAME, "creationTime": ts}]


def _logs():
    return FakeLogs(
        {
            "/aws/lambda/rag-dev": [
                {"timestamp": TS_DAY1, "ingestionTime": TS_DAY1 + 500, "logStreamName": "s1", "eventId": "e1", "message": SECRET_LIKE},
                {"timestamp": TS_DAY2, "ingestionTime": TS_DAY2 + 500, "logStreamName": "s1", "eventId": "e2", "message": "2 日目"},
                # サブスクリプションの後に受け取った分は Firehose が送るので書かない
                {"timestamp": SUB_START, "ingestionTime": SUB_START, "logStreamName": "s1", "eventId": "e3", "message": "Firehose の分"},
            ],
            "/aws/lambda/rag-stream-dev": [
                {"timestamp": TS_DAY2, "ingestionTime": TS_DAY2 + 500, "logStreamName": "s2", "eventId": "e4", "message": "ストリーム"},
            ],
        },
        {"/aws/lambda/rag-dev": _sub(), "/aws/lambda/rag-stream-dev": _sub()},
    )


def _read(body):
    return [json.loads(line) for line in gzip.decompress(body).decode("utf-8").splitlines() if line]


def test_writes_only_before_subscription_by_utc_day_under_logs_prefix():
    logs, s3, lines = _logs(), FakeS3(), []
    totals = mod.run("dev", logs, s3, "bucket", dry_run=False, out=lines.append)

    assert sorted(s3.puts) == [
        "logs/lambda/rag-dev/backfill/1797300000000/2026/12/13/rag-dev-2026-12-13.json.gz",
        "logs/lambda/rag-dev/backfill/1797300000000/2026/12/14/rag-dev-2026-12-14.json.gz",
        "logs/lambda/rag-stream-dev/backfill/1797300000000/2026/12/14/rag-stream-dev-2026-12-14.json.gz",
    ]
    assert totals == {"events": 3, "written": 3, "skipped": 0}
    # 読む範囲は、イベントの時刻の遅れの余裕を足したところまで（選ぶのは受け取った時刻）
    assert all(call["endTime"] == SUB_START + mod.BOUNDARY_SLACK_MS for call in logs.paginate_calls)
    # Firehose と同じ形（1 行 = 1 件。logEvents に id・timestamp・message）
    day1 = _read(s3.objects["logs/lambda/rag-dev/backfill/1797300000000/2026/12/13/rag-dev-2026-12-13.json.gz"])
    assert day1 == [{
        "messageType": "DATA_MESSAGE", "logGroup": "/aws/lambda/rag-dev", "logStream": "s1",
        "subscriptionFilters": [], "backfill": True,
        "logEvents": [{"id": "e1", "timestamp": TS_DAY1, "message": SECRET_LIKE}],
    }]
    day2_ids = [e["id"] for rec in _read(s3.objects["logs/lambda/rag-dev/backfill/1797300000000/2026/12/14/rag-dev-2026-12-14.json.gz"]) for e in rec["logEvents"]]
    assert day2_ids == ["e2"]


def test_never_writes_outside_logs_prefix():
    s3 = FakeS3()
    mod.run("dev", _logs(), s3, "bucket", dry_run=False, out=lambda _: None)
    # chatlogs/（会話ログの正本）と aws/lambda/（失敗の通知が飛ぶ）には書かない
    assert s3.puts and all(k.startswith("logs/lambda/") for k in s3.puts)


def test_existing_keys_are_skipped_not_overwritten():
    existing = "logs/lambda/rag-dev/backfill/1797300000000/2026/12/13/rag-dev-2026-12-13.json.gz"
    s3 = FakeS3(existing=[existing])
    totals = mod.run("dev", _logs(), s3, "bucket", dry_run=False, out=lambda _: None)
    assert s3.objects[existing] == b"old"
    assert totals["skipped"] == 1 and totals["written"] == 2


def test_dry_run_writes_nothing():
    s3 = FakeS3()
    totals = mod.run("dev", _logs(), s3, "bucket", dry_run=True, out=lambda _: None)
    assert s3.puts == [] and totals["written"] == 0 and totals["events"] == 3


def test_output_has_no_log_message_or_bucket_name():
    lines = []
    mod.run("dev", _logs(), FakeS3(), "secret-bucket-123456789012", dry_run=False, out=lines.append)
    printed = "\n".join(lines)
    assert SECRET_LIKE not in printed
    assert "secret-bucket-123456789012" not in printed


def test_stops_without_subscription():
    logs = _logs()
    logs.subscriptions["/aws/lambda/rag-stream-dev"] = [{"filterName": "other", "creationTime": SUB_START}]
    with pytest.raises(mod.BackfillError):
        mod.run("dev", logs, FakeS3(), "bucket", dry_run=True, out=lambda _: None)


def test_large_stream_is_split_into_records():
    events = [{"timestamp": TS_DAY1 - i, "logStreamName": "s", "eventId": f"e{i}", "message": "x"}
              for i in range(mod.EVENTS_PER_RECORD + 5)]
    objects = mod.build_objects("/aws/lambda/rag-dev", "rag-dev", SUB_START, events)
    (count, body), = objects.values()
    records = _read(body)
    assert count == mod.EVENTS_PER_RECORD + 5
    assert [len(r["logEvents"]) for r in records] == [mod.EVENTS_PER_RECORD, 5]
    timestamps = [e["timestamp"] for r in records for e in r["logEvents"]]
    assert timestamps == sorted(timestamps)


def test_boundary_is_ingestion_time_not_event_time():
    """サブスクリプションは作った後に受け取った分だけを送る。境目は受け取った時刻で切る（Codex 指摘 1）。"""
    logs = FakeLogs(
        {"/aws/lambda/rag-dev": [
            # 時刻は作った時刻ちょうどだが、受け取ったのはその前 → Firehose には来ないので、こちらで書く
            {"timestamp": SUB_START, "ingestionTime": SUB_START - 1, "logStreamName": "s", "eventId": "before", "message": "x"},
            # 時刻は前だが、受け取ったのは作った後 → Firehose が送るので書かない
            {"timestamp": SUB_START - 5000, "ingestionTime": SUB_START, "logStreamName": "s", "eventId": "after", "message": "x"},
        ], "/aws/lambda/rag-stream-dev": []},
        {"/aws/lambda/rag-dev": _sub(), "/aws/lambda/rag-stream-dev": _sub()},
    )
    s3 = FakeS3()
    mod.run("dev", logs, s3, "bucket", dry_run=False, out=lambda _: None)
    ids = [e["id"] for key in s3.puts for rec in _read(s3.objects[key]) for e in rec["logEvents"]]
    assert ids == ["before"]


def test_recreated_subscription_writes_to_its_own_folder():
    """作り直したサブスクリプションでは別のフォルダに書き、止めていた間の分も拾える（Codex 指摘 2）。"""
    first = "logs/lambda/rag-dev/backfill/1797300000000/2026/12/13/rag-dev-2026-12-13.json.gz"
    logs = _logs()
    later = SUB_START + 3600_000
    logs.subscriptions = {"/aws/lambda/rag-dev": _sub(later), "/aws/lambda/rag-stream-dev": _sub(later)}
    s3 = FakeS3(existing=[first])
    mod.run("dev", logs, s3, "bucket", dry_run=False, out=lambda _: None)
    assert s3.objects[first] == b"old"
    assert s3.puts and all(f"/backfill/{later}/" in k for k in s3.puts)


def test_concurrent_run_does_not_overwrite():
    """HeadObject の後に別の実行が書いても、上書きせずに飛ばす（Codex 指摘 3）。"""
    racing = "logs/lambda/rag-dev/backfill/1797300000000/2026/12/14/rag-dev-2026-12-14.json.gz"
    s3 = FakeS3(appears_before_put=[racing])
    totals = mod.run("dev", _logs(), s3, "bucket", dry_run=False, out=lambda _: None)
    assert s3.objects[racing] == b"other-run"
    assert racing not in s3.puts
    assert totals["skipped"] == 1 and totals["written"] == 2
