"""chat-management: 失敗一覧 v2（期間・振り分け・言い換え・ヒント・トレース要約）と PUT triage。"""
import importlib.util
import json
import os
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

from datetime import date, timedelta

import pytest
from botocore.exceptions import ClientError

from chatlogs_gsi_fake import install

REPO = Path(__file__).resolve().parents[2]
APP_PATH = REPO / "lambda" / "chat" / "chat-management" / "app.py"


def load_app():
    os.environ.setdefault("CHATLOGS_TABLE", "chatlogs-test")
    os.environ.setdefault("AWS_REGION", "ap-northeast-1")
    os.environ.setdefault("ADMIN_GROUP_NAME", "admin")
    with patch("boto3.resource") as resource:
        table = MagicMock()
        # 既定は空の 1 ページ（MagicMock のままだと LastEvaluatedKey が真になり、履歴の読み出しが止まらない）
        table.query.return_value = {"Items": []}
        resource.return_value.Table.return_value = table
        spec = importlib.util.spec_from_file_location("chat_mgmt_v2", str(APP_PATH))
        mod = importlib.util.module_from_spec(spec)
        sys.modules.pop("chat_mgmt_v2", None)
        spec.loader.exec_module(mod)
        mod.chatlogs_table = table
        return mod, table


def _event(method, path, *, body=None, qs=None, sub="admin-1", groups="admin", path_params=None):
    return {
        "httpMethod": method,
        "path": path,
        "pathParameters": path_params or {},
        "queryStringParameters": qs or {},
        "body": json.dumps(body) if isinstance(body, dict) else body,
        "requestContext": {"authorizer": {"claims": {"sub": sub, "cognito:groups": groups}}},
    }


# ------------------------------------------------------------------ days / filters
def test_admin_list_days_uses_jst_dates_and_retention():
    mod, _ = load_app()
    today = date(2026, 9, 30)
    days = mod.admin_list_days("2026-09-23", "2026-09-23", today=today)
    assert days == [date(2026, 9, 23)]
    # 期間なし = 保存期間（TTL 60 日）＋削除待ちの余裕 7 日: 今日〜67 日前の 68 日、新しい順
    days = mod.admin_list_days(None, None, today=today)
    assert mod.CHATLOG_RETENTION_DAYS == 60 and mod.CHATLOG_TTL_DELETE_GRACE_DAYS == 7
    assert len(days) == 68 and days[0] == today and days[-1] == today - timedelta(days=67)
    # 片方だけ: since だけ = since〜今日 / until だけ = 保存期間の端〜until
    assert mod.admin_list_days("2026-09-28", None, today=today) == [date(2026, 9, 30), date(2026, 9, 29), date(2026, 9, 28)]
    days = mod.admin_list_days(None, "2026-09-01", today=today)
    assert days[0] == date(2026, 9, 1) and days[-1] == today - timedelta(days=67)
    # 明示した端も、保存期間＋余裕より古い日・今日より先の日は読まない
    days = mod.admin_list_days("2020-01-01", "2030-01-01", today=today)
    assert days[0] == today and len(days) == 68
    assert mod.admin_list_days("2026-09-24", "2026-09-23", today=today) == []
    with pytest.raises(ValueError):
        mod.admin_list_days("2026/09/23", None, today=today)


def test_failures_jst_day_boundary_selects_partition_by_jst_date():
    """UTC 2026-09-22T15:00Z は JST 9/23 0:00。9/23 の一覧に入り、その 1 秒前（JST 9/22）は入らない。"""
    mod, _ = load_app()
    fake = install(mod, [
        {"sessionId": "s1", "messageId": "in", "role": "assistant", "timestamp": "2026-09-22T15:00:00Z", "feedback": "bad"},
        {"sessionId": "s1", "messageId": "out", "role": "assistant", "timestamp": "2026-09-22T14:59:59Z", "feedback": "bad"},
        {"sessionId": "s1", "messageId": "last", "role": "assistant", "timestamp": "2026-09-23T14:59:59.999999Z", "feedback": "bad"},
    ])
    out = mod.list_failure_messages(kind="bad", since="2026-09-23", until="2026-09-23")
    assert [f["messageId"] for f in out["failures"]] == ["last", "in"]
    assert fake.days_read() == ["2026-09-23"]
    assert sorted(fake.partition_keys()) == sorted(f"2026-09-23#{n}" for n in range(10))


def _query_capture(mod):
    fake = install(mod)
    return fake


def test_failures_filter_and_open_triage_on_gsi():
    mod, table = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind="all", since="2026-09-23", until="2026-09-23", triage="open")
    captured = fake.calls[0]
    assert captured["IndexName"] == "metricDayShard-timestamp-index"
    assert captured["KeyConditionExpression"] == "#pk = :pk"
    fe = captured["FilterExpression"]
    assert "#ts" not in fe            # 期間は日（パーティション）で区切る
    assert "(attribute_not_exists(#tr) OR #tr.#st = :open)" in fe
    assert "(attribute_not_exists(#del) OR #del = :false)" in fe      # 削除済みを除く
    assert "#role = :assistant" in fe
    assert captured["ExpressionAttributeNames"]["#tr"] == "triage" and captured["ExpressionAttributeNames"]["#st"] == "status"
    # 未使用の値を渡さない（DynamoDB は unused value を拒否する）
    assert set(captured["ExpressionAttributeValues"]) == {":assistant", ":false", ":bad", ":not_found", ":open", ":pk"}
    assert captured["ExpressionAttributeValues"][":false"] == {"BOOL": False}
    table.scan.assert_not_called()


def test_failures_kind_reformulated_and_done_triage():
    mod, table = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind="reformulated", triage="done")
    captured = fake.calls[0]
    fe = captured["FilterExpression"]
    assert "attribute_exists(reformulatedAt)" in fe and "feedback <> :good" in fe
    assert "(attribute_not_exists(documentOpens) OR documentOpens = :zero)" in fe
    assert captured["ExpressionAttributeValues"][":zero"] == {"N": "0"}
    assert "#tr.#st = :tst" in fe and captured["ExpressionAttributeValues"][":tst"] == {"S": "done"}
    assert ":bad" not in captured["ExpressionAttributeValues"]


@pytest.mark.parametrize("kind,expected", [
    ("bad", "feedback = :bad"),
    ("not_found", "#rt = :not_found"),
    ("all", "(feedback = :bad OR #rt = :not_found)"),
])
def test_failures_kind_filters(kind, expected):
    mod, _ = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind=kind, since="2026-09-30", until="2026-09-30")
    assert expected in fake.calls[0]["FilterExpression"]


def test_failures_without_period_reads_retention_window_and_no_scan():
    mod, table = load_app()
    fake = _query_capture(mod)
    out = mod.list_failure_messages(kind="all")
    days = fake.days_read()
    assert len(days) == 68 and days[0] == "2026-09-30" and days[-1] == "2026-07-25"
    assert len(fake.calls) == 68 * 10
    assert "読んでいません" not in out["note"]
    assert out["incomplete"] is False and out["scannedCount"] == 0
    table.scan.assert_not_called()


def test_failures_since_only_reads_until_today():
    mod, _ = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind="all", since="2026-09-29")
    assert fake.days_read() == ["2026-09-30", "2026-09-29"]


def test_failures_until_only_reads_back_to_retention_end():
    mod, _ = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind="all", until="2026-07-26")
    assert fake.days_read() == ["2026-07-26", "2026-07-25"]


def test_failures_merge_shards_and_days_newest_first_with_paging():
    mod, table = load_app()
    table.query.return_value = {"Items": []}
    items = [
        {"sessionId": "s1", "messageId": f"m{i}", "role": "assistant",
         "timestamp": f"2026-09-{28 + i % 3:02d}T0{i % 10}:{i:02d}:00Z", "feedback": "bad"}
        for i in range(40)
    ]
    fake = install(mod, items, page_size=2)
    out = mod.list_failure_messages(kind="bad", limit=100, since="2026-09-28")
    shards = {key.split("#")[1] for key in fake.partition_keys()}
    assert len(shards) == 10
    timestamps = [f["timestamp"] for f in out["failures"]]
    assert timestamps == sorted((it["timestamp"] for it in items), reverse=True)
    assert out["matchedCount"] == 40 and out["scannedCount"] == 40
    assert any("ExclusiveStartKey" in call for call in fake.calls)   # 1 パーティションを最後のページまで読む


def test_failures_reports_truncation_and_pre_limit_match_count():
    mod, table = load_app()
    table.query.return_value = {"Items": []}
    install(mod, [
        {"sessionId": "s1", "messageId": f"m{i}", "role": "assistant", "timestamp": f"2026-09-{i // 60 + 1:02d}T00:{i % 60:02d}:00Z", "feedback": "bad"}
        for i in range(101)
    ])

    out = mod.list_failure_messages(kind="bad", limit=100)

    assert out["count"] == 100
    assert out["matchedCount"] == 101
    assert out["truncated"] is True
    assert out["failures"][0]["messageId"] == "m100" and out["failures"][-1]["messageId"] == "m1"


def test_failures_marks_exact_limit_as_not_truncated():
    mod, table = load_app()
    table.query.return_value = {"Items": []}
    install(mod, [
        {"sessionId": "s1", "messageId": f"m{i}", "role": "assistant", "timestamp": f"2026-09-{i // 60 + 1:02d}T00:{i % 60:02d}:00Z", "feedback": "bad"}
        for i in range(100)
    ])

    out = mod.list_failure_messages(kind="bad", limit=100)

    assert out["matchedCount"] == 100
    assert out["truncated"] is False


def test_note_for_stop_between_days_and_in_the_middle_of_a_day():
    """日の境目で止めた時は「古い日の分」、日の途中なら「その日は途中まで・順不同」と書き分ける。
    （実際の Query で境目ちょうどに止まるかは、空のシャードを読む順に左右されるため注記だけを確かめる）"""
    mod, _ = load_app()
    between = mod._admin_list_note({"incomplete": True, "oldestDayRead": "2026-09-29", "partialDay": None})
    assert "2026-09-29 より前の日は読んでいません（欠けるのは古い日の分です）" in between
    middle = mod._admin_list_note({"incomplete": True, "oldestDayRead": "2026-09-30", "partialDay": "2026-09-29"})
    assert "2026-09-29 は途中で読むのを止め" in middle and "古い日の分です" not in middle
    assert "読んでいません" not in mod._admin_list_note({"incomplete": False})


def test_failures_stop_at_read_limit_in_the_middle_of_a_day():
    mod, table = load_app()
    mod.ADMIN_LIST_MAX_READ_ROWS = 5
    install(mod, [
        {"sessionId": "s1", "messageId": f"m{day}-{i}", "role": "assistant",
         "timestamp": f"2026-09-{day:02d}T00:0{i}:00Z", "feedback": "bad"}
        for day in (28, 29, 30) for i in range(3)
    ])
    out = mod.list_failure_messages(kind="bad", since="2026-09-28")
    # 9/30 の 3 行 + 9/29 の 2 行で枠が尽きる。9/29 は途中、9/28 は読まない
    assert out["incomplete"] is True
    assert out["scannedCount"] == 5
    assert "2026-09-29 は途中で読むのを止め" in out["note"]
    assert "古い順とは限りません" in out["note"]
    assert "古い日の分です" not in out["note"]


def test_failures_single_day_over_read_limit_stops_within_the_day():
    """Codex の再現: 1 日に 2,600 行あっても 2,500 行で止め、incomplete=true を返す。"""
    mod, table = load_app()
    install(mod, [
        {"sessionId": "s1", "messageId": f"m{i}", "role": "assistant",
         "timestamp": f"2026-09-30T{i // 3600:02d}:{i // 60 % 60:02d}:{i % 60:02d}Z", "feedback": "bad"}
        for i in range(2600)
    ])
    out = mod.list_failure_messages(kind="bad", limit=1, since="2026-09-30", until="2026-09-30")
    assert out["scannedCount"] == mod.ADMIN_LIST_MAX_READ_ROWS == 2500
    assert out["incomplete"] is True
    assert "2026-09-30 は途中で読むのを止め" in out["note"]


def test_read_budget_never_exceeds_limit_across_threads():
    mod, _ = load_app()
    mod.ADMIN_LIST_MAX_READ_ROWS = 250
    fake = install(mod, [
        {"sessionId": "s1", "messageId": f"m{i}", "role": "assistant",
         "timestamp": f"2026-09-30T00:{i // 60 % 60:02d}:{i % 60:02d}Z", "feedback": "bad"}
        for i in range(1000)
    ])
    out = mod.list_failure_messages(kind="bad", since="2026-09-30", until="2026-09-30")
    assert out["scannedCount"] == 250 and out["incomplete"] is True
    assert all(call["Limit"] <= mod.ADMIN_LIST_QUERY_PAGE_ROWS for call in fake.calls)


def test_failures_explicit_old_since_is_clipped_and_reported():
    """明示した since が保存期間＋余裕より古い時: 区切って読み、注記に読んだ期間を出す。余裕の範囲の行は読める。"""
    mod, _ = load_app()
    fake = install(mod, [
        # 今日 9/30 の 67 日前 = 7/25（保存期間 60 日を過ぎた削除待ちの行）
        {"sessionId": "s1", "messageId": "grace", "role": "assistant", "timestamp": "2026-07-25T03:00:00Z", "feedback": "bad"},
    ])
    out = mod.list_failure_messages(kind="bad", since="2020-01-01", until="2026-07-25")
    assert [f["messageId"] for f in out["failures"]] == ["grace"]
    assert fake.days_read() == ["2026-07-25"]
    assert "2026-07-25 より前は" in out["note"] and "読んだ期間: 2026-07-25〜2026-07-25" in out["note"]


def _bad(day, i, month=9):
    return {"sessionId": "s1", "messageId": f"m{month}-{day}-{i}", "role": "assistant",
            "timestamp": f"2026-{month:02d}-{day:02d}T{i // 3600:02d}:{i // 60 % 60:02d}:{i % 60:02d}Z", "feedback": "bad"}


def test_days_are_read_one_at_a_time_even_with_many_workers():
    """並列数を 20 にしても、1 回に読むのは 1 日だけ。古い日が新しい日の枠を先に使わない。"""
    from concurrent.futures import ThreadPoolExecutor

    mod, _ = load_app()
    mod.ADMIN_LIST_QUERY_WORKERS = 20
    mod.ADMIN_LIST_MAX_READ_ROWS = 2
    batches = []

    class SpyPool(ThreadPoolExecutor):
        def map(self, fn, *iterables, **kwargs):
            keys = list(iterables[0])
            batches.append({(key[1] if isinstance(key, tuple) else key).split("#")[0] for key in keys})
            return super().map(fn, keys, **kwargs)

    mod.ThreadPoolExecutor = SpyPool
    fake = install(mod, [_bad(30, 0), _bad(30, 1), _bad(29, 0)])
    out = mod.list_failure_messages(kind="bad", since="2026-09-29", until="2026-09-30")
    assert batches and all(len(days) == 1 for days in batches)      # 1 回に渡すのは 1 日のシャードだけ
    assert {f["timestamp"][:10] for f in out["failures"]} == {"2026-09-30"}
    days_in_call_order = [key.split("#")[0] for key in fake.partition_keys()]
    assert days_in_call_order == sorted(days_in_call_order, reverse=True)   # 9/30 を全部読んでから 9/29
    assert out["incomplete"] is True


def test_clipped_period_with_read_limit_reports_only_days_actually_read():
    mod, _ = load_app()
    install(mod, [_bad(30, i) for i in range(2501)])
    out = mod.list_failure_messages(kind="bad", limit=1, since="2020-01-01", until="2026-09-30")
    note = out["note"]
    assert "読んだ期間: 2026-09-30（途中まで）〜2026-09-30" in note
    assert "2026-07-25〜" not in note
    assert "2026-09-30 は途中で読むのを止め" in note


def test_today_is_taken_once_per_request_across_midnight():
    """日の一覧を求めた後に日付が変わっても、注記の下端は同じ「今日」から求める。"""
    mod, _ = load_app()
    install(mod, [_bad(25, 0, month=7)])
    calls = iter([date(2026, 9, 30), date(2026, 10, 1)])
    mod._today_jst = lambda: next(calls)
    out = mod.list_failure_messages(kind="bad", since="2026-07-25", until="2026-07-25")
    assert out["count"] == 1
    assert "より前は" not in out["note"]


def test_exact_limit_with_continuation_key_is_reported_as_maybe_incomplete():
    """枠をちょうど使い切り、最後のページに続きのキーが付くと、残りが無くても確かめられない。
    incomplete=true のまま、「読み残しがあるかもしれない」と読める注記にする。"""
    mod, _ = load_app()
    mod.ADMIN_LIST_MAX_READ_ROWS = 2
    fake = install(mod, [_bad(30, 0), _bad(30, 1)])
    fake.key_on_full_page = True
    out = mod.list_failure_messages(kind="bad", since="2026-09-30", until="2026-09-30")
    assert out["count"] == 2 and out["scannedCount"] == 2
    assert out["incomplete"] is True
    assert "読み残しがあるかもしれません" in out["note"]
    assert "最後まで読めたことを確かめられていません" in out["note"]


def test_failures_explicit_period_entirely_before_floor_reports_not_read():
    mod, _ = load_app()
    fake = install(mod)
    out = mod.list_failure_messages(kind="bad", since="2026-07-01", until="2026-07-02")
    assert out["count"] == 0 and fake.calls == []
    assert "2026-07-25 より前は" in out["note"] and "読んだ期間" not in out["note"]


def test_failures_within_window_has_no_clipping_note():
    mod, _ = load_app()
    install(mod)
    out = mod.list_failure_messages(kind="bad", since="2026-09-01", until="2026-09-30")
    assert "より前は" not in out["note"]


def test_chat_management_has_no_scan_call():
    source = APP_PATH.read_text(encoding="utf-8")
    assert ".scan(" not in source


def test_failures_bad_request_on_invalid_date():
    mod, _ = load_app()
    resp = mod.lambda_handler(_event("GET", "/chat/admin/failures", qs={"since": "yesterday"}), None)
    assert resp["statusCode"] == 400


# ------------------------------------------------------------------ enrichment
def test_failures_items_include_opened_reformulated_triage_hints_and_trace():
    mod, table = load_app()
    assistant = {
        "sessionId": "s1", "messageId": "a1", "role": "assistant", "timestamp": "2026-09-23T01:47:00Z",
        "feedback": "bad", "feedbackReason": "wrong_doc", "responseType": "pages", "content": "回答",
        "queryFilters": {"modelType": "AXIEZ", "category": ["spec", "tech_info"]},
        "documentOpens": 2, "reformulatedAt": "2026-09-23T01:50:00Z",
        "triage": {"status": "in_progress", "cause": "snippet", "note": "表崩れ", "ref": "#112"},
        # 検索トレース第 1 版（docs/design-2026-09-10-retrieval-trace.md §3）の形
        "retrievalTrace": {
            "searchAttempts": [{"stage": "initial", "latencyMs": 820}],
            "gate": {"responseType": "pages", "scores": [0.41, 0.35, 0.2], "selectedCount": 1,
                     "excludedCounts": {"model_scope": 3, "dedupe": 1, "below_threshold": 20, "limit": 5}},
            "generation": {"inputTokens": 3700, "outputTokens": 500, "latencyMs": 9305},
            "latencyMs": {"total": 10400},
            "candidates": [{"rank": 1, "score": 0.41, "selected": True},
                           {"rank": 27, "score": 0.35, "excludedBy": "model_scope"}]},
    }
    install(mod, [assistant])
    table.query.return_value = {"Items": [
        {"sessionId": "s1", "messageId": "u0", "role": "user", "timestamp": "2026-09-23T01:40:00Z", "content": "最初"},
        {"sessionId": "s1", "messageId": "c0", "role": "assistant", "timestamp": "2026-09-23T01:40:10Z", "responseType": "clarify"},
        {"sessionId": "s1", "messageId": "u1", "role": "user", "timestamp": "2026-09-23T01:46:00Z", "content": "かご枠の水平"},
        # DynamoDB は呼び出しごとに別の項目を返す（履歴の読み出しがトレースを外しても一覧側に影響しない）
        dict(assistant),
    ]}
    out = mod.list_failure_messages(kind="all")
    it = out["failures"][0]
    assert it["userQuery"] == "かご枠の水平"
    assert it["opened"] == 2 and it["reformulated"] is False        # 資料を開いたので言い換えではない
    assert it["signals"] == ["bad"]
    assert it["triage"]["status"] == "in_progress" and it["triage"]["ref"] == "#112"
    assert it["traceSummary"] == {"mergedCount": 26, "selectedCount": 1, "excludedByModelScope": 3, "topScore": 0.41,
                                  "inputTokens": 3700, "outputTokens": 500,
                                  "latencyMs": {"retrieve": 820, "generate": 9305, "total": 10400}}
    hints = it["hints"]
    assert any("機種スコープで 3 件除外" in h for h in hints)
    assert any("上位スコアが弱い（0.41）" in h for h in hints)
    assert any("資料は開かれた（2 件）" in h for h in hints)
    assert any("聞き返し後" in h for h in hints)
    assert out["triage"] == "all"


def test_build_hints_reformulation_and_category_narrowing():
    mod, _ = load_app()
    item = {"responseType": "not_found", "reformulatedAt": "x", "queryFilters": {"category": ["spec", "std"]}}
    hints = mod.build_hints(item, {"mergedCount": 3, "topScore": 0.6, "excludedByModelScope": 0})
    assert hints == ["カテゴリ過絞り（候補 3 件）", "言い換え後に評価なし → 暗黙の失敗"]
    assert mod.build_hints({"responseType": "pages"}, None) == []


def test_triage_defaults_to_open_and_wishes_carry_session_and_triage():
    mod, table = load_app()
    assert mod.normalize_triage({})["status"] == "open"
    install(mod, [{"sessionId": "wish-u1", "messageId": "w1", "role": "product_wish", "content": "要望",
                   "timestamp": "2026-09-30T00:00:00Z", "userId": "u1", "triage": {"status": "done", "ref": "#104"}}])
    out = mod.list_product_wishes()
    assert out["wishes"][0]["sessionId"] == "wish-u1" and out["wishes"][0]["triage"]["status"] == "done"


def _wish(day, i):
    return {"sessionId": "wish-u1", "messageId": f"w{day}-{i}", "role": "product_wish", "content": "要望",
            "timestamp": f"2026-09-{day:02d}T0{i}:00:00Z", "userId": "u1"}


def test_wishes_stop_after_limit_reached_with_same_top_items():
    """新しい日から読み、limit 件に届いた日で止める。結果は全期間の新しい順の上位 limit 件と同じ。"""
    mod, table = load_app()
    items = [_wish(day, i) for day in (30, 29, 28, 20) for i in range(3)]
    fake = install(mod, items)
    out = mod.list_product_wishes(limit=4)
    expected = sorted(items, key=lambda it: it["timestamp"], reverse=True)[:4]
    assert [w["messageId"] for w in out["wishes"]] == [it["messageId"] for it in expected]
    assert fake.days_read() == ["2026-09-30", "2026-09-29"]      # 9/28 以前は読まない
    assert out["incomplete"] is False and out["scannedCount"] == 6
    fe = fake.calls[0]["FilterExpression"]
    assert "#role = :wish" in fe and "(attribute_not_exists(#del) OR #del = :false)" in fe
    table.scan.assert_not_called()


def test_wishes_read_to_retention_end_when_few():
    mod, _ = load_app()
    fake = install(mod, [_wish(1, 0)])
    out = mod.list_product_wishes(limit=50)
    assert out["count"] == 1 and out["incomplete"] is False
    assert len(fake.days_read()) == 68


def test_wishes_stop_at_read_limit_and_report_incomplete():
    mod, _ = load_app()
    mod.ADMIN_LIST_MAX_READ_ROWS = 2
    install(mod, [_wish(day, i) for day in (30, 29) for i in range(3)])
    out = mod.list_product_wishes(limit=50)
    assert out["incomplete"] is True and out["count"] == 2 and out["scannedCount"] == 2
    assert "2026-09-30 は途中で読むのを止め" in out["note"]


def test_template_chat_role_has_no_scan():
    template = (REPO / "infrastructure" / "sam" / "phase2-template.yaml").read_text(encoding="utf-8")
    start = template.index("PolicyName: ChatLogsAccess")
    end = template.index("Tags:", start)
    block = template[start:end]
    assert "dynamodb:Scan" not in block
    assert "metricDayShard-timestamp-index" in block


# ------------------------------------------------------------------ PUT triage
def test_put_triage_updates_row_with_actor():
    mod, table = load_app()
    resp = mod.lambda_handler(_event(
        "PUT", "/chat/admin/messages/s1/a1/triage",
        body={"status": "done", "cause": "search", "note": "年度で絞ると落ちる", "ref": "G017"},
        path_params={"sessionId": "s1", "messageId": "a1"},
    ), None)
    assert resp["statusCode"] == 200
    kw = table.update_item.call_args.kwargs
    assert kw["Key"] == {"sessionId": "s1", "messageId": "a1"}
    t = kw["ExpressionAttributeValues"][":t"]
    assert t["status"] == "done" and t["cause"] == "search" and t["ref"] == "G017" and t["by"] == "admin-1" and t["at"].endswith("Z")
    assert "#role = :assistant OR #role = :wish" in kw["ConditionExpression"]
    assert json.loads(resp["body"])["triage"]["status"] == "done"


def test_put_triage_parses_ids_from_path_when_params_missing():
    mod, table = load_app()
    resp = mod.lambda_handler(_event("PUT", "/dev/chat/admin/messages/wish-u1/w%201/triage", body={"status": "in_progress"}), None)
    assert resp["statusCode"] == 200
    assert table.update_item.call_args.kwargs["Key"] == {"sessionId": "wish-u1", "messageId": "w 1"}


@pytest.mark.parametrize("body", [{"status": "nope"}, {"status": "done", "cause": "bogus"}, {"status": "open", "note": "x" * 201}])
def test_put_triage_validation(body):
    mod, table = load_app()
    resp = mod.lambda_handler(_event("PUT", "/chat/admin/messages/s1/a1/triage", body=body, path_params={"sessionId": "s1", "messageId": "a1"}), None)
    assert resp["statusCode"] == 400
    table.update_item.assert_not_called()


def test_put_triage_forbidden_and_not_found():
    mod, table = load_app()
    resp = mod.lambda_handler(_event("PUT", "/chat/admin/messages/s1/a1/triage", body={"status": "done"},
                                     path_params={"sessionId": "s1", "messageId": "a1"}, groups="user"), None)
    assert resp["statusCode"] == 403
    table.update_item.side_effect = ClientError({"Error": {"Code": "ConditionalCheckFailedException", "Message": "x"}}, "UpdateItem")
    resp = mod.lambda_handler(_event("PUT", "/chat/admin/messages/s1/missing/triage", body={"status": "done"},
                                     path_params={"sessionId": "s1", "messageId": "missing"}), None)
    assert resp["statusCode"] == 404


@pytest.mark.parametrize("route", ["messages", "failures", "triage"])
def test_client_errors_log_route_templates_and_return_generic_500(route, capsys):
    mod, table = load_app()
    failure = ClientError(
        {"Error": {"Code": "AccessDeniedException", "Message": "private AWS detail"}},
        "Query",
    )
    sensitive_ids = ("sensitive-session-id", "sensitive-message-id")

    if route == "messages":
        table.query.return_value = {"Items": [{"userId": "user-1"}]}
        mod.get_session_messages = MagicMock(side_effect=failure)
        event = _event(
            "GET", f"/chat/sessions/{sensitive_ids[0]}/messages",
            path_params={"sessionId": sensitive_ids[0]},
        )
        expected_resource = "/chat/sessions/{sessionId}/messages"
    elif route == "failures":
        mod.chatlogs_client = MagicMock()
        mod.chatlogs_client.query.side_effect = failure
        event = _event("GET", "/chat/admin/failures")
        expected_resource = "/chat/admin/failures"
    else:
        table.update_item.side_effect = failure
        event = _event(
            "PUT", f"/chat/admin/messages/{sensitive_ids[0]}/{sensitive_ids[1]}/triage",
            body={"status": "done"},
            path_params={"sessionId": sensitive_ids[0], "messageId": sensitive_ids[1]},
        )
        expected_resource = "/chat/admin/messages/{sessionId}/{messageId}/triage"

    response = mod.lambda_handler(event, None)
    output = capsys.readouterr().out
    body = json.loads(response["body"])

    assert response["statusCode"] == 500
    assert body == {"error": "InternalServerError", "message": "An unexpected error occurred"}
    assert f"method={event['httpMethod']}" in output
    assert f"resource={expected_resource}" in output
    assert "exception_type=ClientError" in output
    assert "error_code=AccessDeniedException" in output
    for sensitive in (*sensitive_ids, "private AWS detail", "user-1"):
        assert sensitive not in output
        assert sensitive not in response["body"]


# ------------------------------------------------------------------ regression: unused expression names
@pytest.mark.parametrize("kind", ["all", "bad", "not_found", "reformulated"])
@pytest.mark.parametrize("triage", ["all", "open", "done"])
@pytest.mark.parametrize("since", [None, "2026-09-05"])
def test_failures_expression_names_exactly_match_expression(kind, triage, since):
    """式で使っていない別名を渡すと DynamoDB が ValidationException（"unused in expressions"）を返す。
    2026-09-11 に kind=reformulated（と旧来の kind=bad）で #rt が余って 500 になった回帰防止。"""
    import re
    mod, table = load_app()
    fake = _query_capture(mod)
    mod.list_failure_messages(kind=kind, since=since, until=since, triage=triage)
    captured = fake.calls[0]
    used = set(re.findall(r"#\w+", captured["FilterExpression"] + " " + captured["KeyConditionExpression"]))
    assert set(captured["ExpressionAttributeNames"]) == used
