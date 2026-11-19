"""scripts/knowledge/loop_metrics.py の単体テスト（すべて合成データ）。

確かめること:
- 週の境界（JST 月曜）・未回答の数え方・再質問の照合（同じ利用者・14 日以内・質問の表記ゆれ）
- 台帳の候補・Yes/No・公開・停止、AI 案の生成ログ
- 出力に質問文・利用者 ID・メッセージ ID が出ないこと
- DynamoDB からは Query だけを使い、範囲と行数の上限を守ること
"""
import importlib.util
import json
from datetime import date
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = ROOT / "scripts" / "knowledge" / "loop_metrics.py"

_spec = importlib.util.spec_from_file_location("loop_metrics", MODULE_PATH)
loop_metrics = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(loop_metrics)

CARD = "KH-ALL-1D2G-PAD-REVERSED-324"
QUESTION = "1D2G の PAD 位置は？"
SYNTHETIC_USER = "synthetic-user-0001"
SYNTHETIC_MESSAGE = "synthetic-message-0042"


def user_row(session, message, user, at, content, **extra):
    return {"sessionId": session, "messageId": message, "userId": user, "role": "user",
            "timestamp": at, "content": content, **extra}


def assistant_row(session, message, user, at, response_type="pages", feedback=None, cards=(), **extra):
    row = {"sessionId": session, "messageId": message, "userId": user, "role": "assistant",
           "timestamp": at, "responseType": response_type, "content": "synthetic answer"}
    if feedback:
        row["feedback"] = feedback
    if cards:
        row["sourceDocuments"] = [{"sourceUri": f"s3://bucket/releases/r1/documents/{card}.md"}
                                  for card in cards]
    return {**row, **extra}


def reask_chat(*, reask_at="2026-11-20T01:00:05Z", reask_user=SYNTHETIC_USER, reply_type="pages",
               reply_cards=(CARD,), reask_question=QUESTION):
    """11/17 に未回答 → 11/20 に同じ質問（表記違い）→ 答えられた、の合成シナリオ。"""
    return [
        user_row("S1", "m1", SYNTHETIC_USER, "2026-11-17T01:00:00Z", QUESTION),
        assistant_row("S1", "m2", SYNTHETIC_USER, "2026-11-17T01:00:05Z", response_type="not_found"),
        user_row("S2", "m3", reask_user, reask_at, reask_question.replace(" ", "")),
        assistant_row("S2", "m4", reask_user, _plus_seconds(reask_at, 5), response_type=reply_type,
                      cards=reply_cards),
    ]


def _plus_seconds(at, seconds):
    from datetime import datetime, timedelta
    moment = datetime.fromisoformat(at.replace("Z", "+00:00")) + timedelta(seconds=seconds)
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def publish_event(card, at, *, withdraw=False):
    target = ("withdrawal:" if withdraw else "publication:") + card
    return {"kind": "event", "role": "publish", "target": target, "at": at,
            "result": {"knowledgeId": card, "generation": 2}}


def test_week_start_uses_jst_monday_boundary():
    before = loop_metrics.parse_time("2026-11-15T14:59:59Z")  # JST 日曜 23:59:59
    after = loop_metrics.parse_time("2026-11-15T15:00:00Z")  # JST 月曜 00:00
    assert loop_metrics.week_start(before) == "2026-11-09"
    assert loop_metrics.week_start(after) == "2026-11-16"


def test_parse_time_accepts_iso_cloudwatch_and_epoch():
    iso = loop_metrics.parse_time("2026-11-17T01:00:00Z")
    cloudwatch = loop_metrics.parse_time("2026-11-17 01:00:00.123")
    epoch = loop_metrics.parse_time(int(iso.timestamp()))
    assert iso == cloudwatch.replace(microsecond=0) == epoch
    assert loop_metrics.parse_time("not a time") is None
    assert loop_metrics.parse_time(True) is None


def test_question_key_ignores_case_width_space_and_punctuation():
    assert loop_metrics.question_key("ＰＡＤ 位置は？") == loop_metrics.question_key("pad位置は")
    assert loop_metrics.question_key("PAD位置") != loop_metrics.question_key("PAD取付")
    assert loop_metrics.question_key("？。 ") is None


def test_reask_answered_with_loop_card_is_counted():
    ledger = [publish_event(CARD, "2026-11-18T10:00:00Z")]
    report = loop_metrics.build_report(reask_chat(), ledger, [], salt="t")
    total = report["total"]
    assert (total["unanswered"], total["reasks"], total["answered"], total["linked"]) == (1, 1, 1, 1)
    assert total["answered_rate"] == 100.0
    assert total["linked_rate"] == 100.0


def test_reask_answered_without_loop_card_is_not_linked():
    ledger = [publish_event(CARD, "2026-11-21T10:00:00Z")]  # 答えた後に公開された
    report = loop_metrics.build_report(reask_chat(), ledger, [], salt="t")
    assert report["total"]["answered"] == 1
    assert report["total"]["linked"] == 0


def test_reask_by_another_user_is_not_matched():
    report = loop_metrics.build_report(reask_chat(reask_user="synthetic-user-0002"), [], [], salt="t")
    assert report["total"]["reasks"] == 0
    assert report["total"]["answered_rate"] is None


def test_reask_after_fourteen_days_is_not_matched():
    report = loop_metrics.build_report(reask_chat(reask_at="2026-12-02T01:00:00Z"), [], [], salt="t")
    assert report["total"]["reasks"] == 0


def test_reask_answered_as_not_found_is_counted_but_not_answered():
    report = loop_metrics.build_report(reask_chat(reply_type="not_found"), [], [], salt="t")
    assert report["total"]["reasks"] == 1
    assert report["total"]["answered"] == 0
    assert report["total"]["answered_rate"] == 0.0


def test_bad_feedback_on_reply_is_not_answered():
    chat = reask_chat()
    chat[-1] = {**chat[-1], "feedback": "bad"}
    report = loop_metrics.build_report(chat, [], [], salt="t")
    assert report["total"]["answered"] == 0


def test_duplicate_message_rows_are_counted_once():
    chat = reask_chat() + reask_chat()[:2]
    report = loop_metrics.build_report(chat, [], [], salt="t")
    assert report["total"]["unanswered"] == 1


def test_unanswered_counts_not_found_and_bad_feedback_only():
    chat = [
        user_row("S9", "u1", SYNTHETIC_USER, "2026-11-17T02:00:00Z", "質問A"),
        assistant_row("S9", "a1", SYNTHETIC_USER, "2026-11-17T02:00:01Z", response_type="not_found"),
        user_row("S9", "u2", SYNTHETIC_USER, "2026-11-17T03:00:00Z", "質問B"),
        assistant_row("S9", "a2", SYNTHETIC_USER, "2026-11-17T03:00:01Z", feedback="bad"),
        user_row("S9", "u3", SYNTHETIC_USER, "2026-11-17T04:00:00Z", "質問C"),
        assistant_row("S9", "a3", SYNTHETIC_USER, "2026-11-17T04:00:01Z", feedback="good"),
    ]
    assert loop_metrics.build_report(chat, [], [], salt="t")["total"]["unanswered"] == 2


def test_ledger_counts_candidates_yes_no_publish_and_withdraw():
    ledger = [
        {"kind": "candidate", "candidateId": "c1", "submittedAt": 1795_000_000, "intakeKind": "not_found"},
        {"kind": "candidate", "candidateId": "c2", "submittedAt": 1795_000_000},
        {"kind": "event", "role": "edit", "target": "candidate:c1", "at": 1795_000_100,
         "result": {"knowledgeId": CARD, "workingRevision": 1}},
        {"kind": "event", "role": "edit", "target": "candidate:c2", "at": 1795_000_200,
         "result": {"candidateId": "c2", "candidateRevision": 2, "state": "rejected"}},
        publish_event(CARD, "2026-11-18T10:00:00Z"),
        publish_event(CARD, "2026-11-25T10:00:00Z"),
        publish_event(CARD, "2026-11-26T10:00:00Z", withdraw=True),
    ]
    report = loop_metrics.build_report([], ledger, [], salt="t")
    total = report["total"]
    assert total["candidate_linked"] == 1
    assert total["candidate_unknown"] == 1
    assert total["yes"] == 1
    assert total["no"] == 1
    assert total["published"] == 1  # 同じ knowledgeId は合計で 1 枚
    assert total["withdrawn"] == 1


def test_loop_start_excludes_earlier_rows():
    chat = reask_chat()
    ledger = [publish_event(CARD, "2026-11-18T10:00:00Z")]
    before_start = loop_metrics.build_report(chat, ledger, [], salt="t",
                                             loop_start=date(2026, 11, 20))
    assert before_start["total"]["unanswered"] == 0
    assert before_start["total"]["published"] == 0


def test_rewrite_logs_count_validated_generations_and_failures():
    rows = [
        {"event": "knowhow_rewrite", "stage": "validate", "status": "ok", "@timestamp": "2026-11-17 01:00:00.000"},
        {"event": "knowhow_rewrite", "stage": "validate", "status": "rejected",
         "timestamp": "2026-11-17T01:05:00Z"},
        {"event": "knowhow_rewrite", "stage": "generate", "status": "timeout", "timestamp": "2026-11-17T01:06:00Z"},
        {"message": json.dumps({"event": "knowhow_rewrite", "stage": "validate", "status": "ok"}),
         "timestamp": "2026-11-17T01:07:00Z"},
        {"event": "knowhow_rewrite", "stage": "input", "status": "rejected", "timestamp": "2026-11-17T01:08:00Z"},
    ]
    report = loop_metrics.build_report([], [], rows, salt="t")
    assert report["total"]["generated"] == 2
    assert report["total"]["generation_failed"] == 3  # 検証拒否・タイムアウト・入力拒否


def test_rates_are_none_when_nothing_was_reasked_and_render_as_dash():
    report = loop_metrics.build_report([], [], [], salt="t")
    markdown = loop_metrics.render_markdown(report)
    assert "| 合計 |" in markdown
    assert markdown.split("\n")[-1].endswith("| - | - |")


def test_output_contains_no_question_text_or_raw_ids():
    ledger = [publish_event(CARD, "2026-11-18T10:00:00Z")]
    report = loop_metrics.build_report(reask_chat(), ledger, [], salt="secret-salt")
    dumped = loop_metrics.render_markdown(report) + json.dumps(report, ensure_ascii=False, default=str)
    for secret in (QUESTION, "1D2G の PAD", SYNTHETIC_USER, "m1", "m2", "S1", "S2", "secret-salt"):
        assert secret not in dumped


def test_salt_changes_user_hash_but_not_counts():
    chat = reask_chat()
    first = loop_metrics.build_report(chat, [], [], salt="a")["total"]
    second = loop_metrics.build_report(chat, [], [], salt="b")["total"]
    assert first["reasks"] == second["reasks"] == 1


class FakeTable:
    """query だけを持つ。scan を呼ばれたら AttributeError で失敗する。"""

    def __init__(self, pages):
        self.pages = pages
        self.calls = []

    def query(self, **kwargs):
        self.calls.append(kwargs)
        key = (kwargs["ExpressionAttributeValues"][":shard"], kwargs.get("ExclusiveStartKey") is not None)
        return self.pages.get(key, {"Items": []})


def test_dynamodb_reader_queries_each_day_and_shard_and_follows_pagination():
    table = FakeTable({
        ("2026-11-16#0", False): {"Items": [{"a": 1}], "LastEvaluatedKey": {"pk": "x"}},
        ("2026-11-16#0", True): {"Items": [{"a": 2}]},
        ("2026-11-17#1", False): {"Items": [{"a": 3}]},
    })
    items = list(loop_metrics.iter_chatlog_items(table, date(2026, 11, 16), date(2026, 11, 17), 2, 100))
    assert [item["a"] for item in items] == [1, 2, 3]
    assert len(table.calls) == 2 * 2 + 1  # 2 日 × 2 シャード + 2 ページ目の 1 回
    assert all(call["IndexName"] == "metricDayShard-timestamp-index" for call in table.calls)
    assert not hasattr(table, "scan")


def test_dynamodb_reader_stops_at_max_rows():
    table = FakeTable({("2026-11-16#0", False): {"Items": [{"a": 1}, {"a": 2}, {"a": 3}]}})
    with pytest.raises(ValueError, match="max-rows"):
        list(loop_metrics.iter_chatlog_items(table, date(2026, 11, 16), date(2026, 11, 16), 1, 2))


def test_dynamo_mode_requires_a_bounded_range(capsys):
    assert loop_metrics.main(["--dynamodb-table", "t"]) == 2
    assert loop_metrics.main(["--dynamodb-table", "t", "--since", "2026-11-17", "--until", "2026-11-16"]) == 2
    assert loop_metrics.main(["--dynamodb-table", "t", "--since", "2026-01-01", "--until", "2026-12-31"]) == 2


def test_cli_reads_jsonl_and_prints_table_with_notes(tmp_path, capsys):
    chat_path = tmp_path / "chat.jsonl"
    chat_path.write_text("\n".join(json.dumps(row, ensure_ascii=False) for row in reask_chat()) + "\n",
                         encoding="utf-8")
    code = loop_metrics.main(["--chatlogs", str(chat_path)])
    out = capsys.readouterr().out
    assert code == 0
    assert "| 週（JST 月曜） |" in out
    assert "--ledger 未指定" in out
    assert "--rewrite-logs 未指定" in out
    assert QUESTION not in out


def test_cli_json_output_and_error_without_row_content(tmp_path, capsys):
    bad = tmp_path / "bad.jsonl"
    bad.write_text('{"ok": 1}\nthis is a secret question\n', encoding="utf-8")
    assert loop_metrics.main(["--chatlogs", str(bad)]) == 2
    err = capsys.readouterr().err
    assert "secret question" not in err
    assert "bad.jsonl:2" in err

    good = tmp_path / "chat.jsonl"
    good.write_text(json.dumps(reask_chat()[0], ensure_ascii=False) + "\n", encoding="utf-8")
    assert loop_metrics.main(["--chatlogs", str(good), "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert set(payload) >= {"weeks", "total", "notes", "chatRecords"}


def test_cli_requires_an_input(capsys):
    assert loop_metrics.main([]) == 2


def _origin(message_id):
    import hashlib
    return hashlib.sha256(message_id.encode("utf-8")).hexdigest()


def test_candidate_intake_kind_counts_unanswered_and_feedback_bad_origins():
    ledger = [
        {"kind": "candidate", "candidateId": "c1", "submittedAt": 1795_000_000, "intakeKind": "not_found",
         "originRef": {"id": _origin("synthetic-message-0042"), "revision": 1}},
        {"kind": "candidate", "candidateId": "c2", "submittedAt": 1795_000_000, "intakeKind": "feedback_bad",
         "originRef": {"id": _origin("synthetic-message-0099"), "revision": 1}},
        {"kind": "candidate", "candidateId": "c3", "submittedAt": 1795_000_000, "intakeKind": "manual"},
    ]
    total = loop_metrics.build_report([], ledger, [], salt="t")["total"]
    assert total["candidate_linked"] == 2
    assert total["candidate_unknown"] == 1


def test_candidate_is_matched_when_its_origin_hash_equals_an_unanswered_message():
    chat = [
        user_row("S1", "u1", SYNTHETIC_USER, "2026-11-17T01:00:00Z", QUESTION),
        assistant_row("S1", SYNTHETIC_MESSAGE, SYNTHETIC_USER, "2026-11-17T01:00:05Z", response_type="not_found"),
        user_row("S1", "u2", SYNTHETIC_USER, "2026-11-17T02:00:00Z", "別の質問"),
        assistant_row("S1", "other-message", SYNTHETIC_USER, "2026-11-17T02:00:05Z", response_type="pages"),
    ]
    ledger = [
        {"kind": "candidate", "candidateId": "c1", "submittedAt": 1795_000_000, "intakeKind": "not_found",
         "originRef": {"id": _origin(SYNTHETIC_MESSAGE), "revision": 1}},
        {"kind": "candidate", "candidateId": "c2", "submittedAt": 1795_000_000, "intakeKind": "not_found",
         "originRef": {"id": _origin("no-such-message"), "revision": 1}},
    ]
    total = loop_metrics.build_report(chat, ledger, [], salt="t")["total"]
    assert total["candidate_linked"] == 2
    assert total["candidate_matched"] == 1


def test_rewrite_attempts_and_instructions_are_counted_without_text():
    rows = [
        {"event": "knowhow_rewrite", "stage": "validate", "status": "ok", "attempt": 1,
         "hasInstruction": False, "timestamp": "2026-11-17T01:00:00Z"},
        {"event": "knowhow_rewrite", "stage": "validate", "status": "ok", "attempt": 2,
         "hasInstruction": True, "timestamp": "2026-11-17T01:05:00Z"},
        {"event": "knowhow_rewrite", "stage": "validate", "status": "ok", "attempt": 3,
         "hasInstruction": True, "timestamp": "2026-11-17T01:09:00Z"},
    ]
    total = loop_metrics.build_report([], [], rows, salt="t")["total"]
    assert total["generated"] == 3
    assert total["regenerated"] == 2
    assert total["instructed"] == 2


def test_rewrite_rows_without_attempt_fields_are_first_attempts():
    rows = [{"event": "knowhow_rewrite", "stage": "validate", "status": "ok", "timestamp": "2026-11-17T01:00:00Z"}]
    total = loop_metrics.build_report([], [], rows, salt="t")["total"]
    assert total["generated"] == 1
    assert total["regenerated"] == 0
    assert total["instructed"] == 0


def test_decisions_are_split_by_ai_proposal_source():
    ledger = [
        {"kind": "event", "role": "edit", "target": "candidate:c1", "at": 1795_000_100,
         "source": "ai_proposal", "result": {"knowledgeId": CARD, "workingRevision": 1}},
        {"kind": "event", "role": "edit", "target": "candidate:c2", "at": 1795_000_200,
         "source": "ai_proposal", "result": {"candidateId": "c2", "state": "rejected"}},
        {"kind": "event", "role": "edit", "target": "candidate:c3", "at": 1795_000_300,
         "source": "manual", "result": {"knowledgeId": CARD, "workingRevision": 2}},
        {"kind": "event", "role": "edit", "target": "candidate:c4", "at": 1795_000_400,
         "result": {"candidateId": "c4", "state": "rejected"}},
    ]
    total = loop_metrics.build_report([], ledger, [], salt="t")["total"]
    assert total["yes"] == 2
    assert total["no"] == 2
    assert total["ai_decided"] == 2


def test_knowhow_card_ids_on_an_answer_link_it_to_loop_cards():
    chat = reask_chat(reply_cards=())
    chat[3] = {**chat[3], "knowhowCardIds": [CARD]}
    ledger = [publish_event(CARD, "2026-11-18T10:00:00Z")]
    total = loop_metrics.build_report(chat, ledger, [], salt="t")["total"]
    assert total["reasks"] == 1
    assert total["answered"] == 1
    assert total["linked"] == 1


def test_knowhow_card_ids_are_not_counted_for_other_cards():
    chat = reask_chat(reply_cards=())
    chat[3] = {**chat[3], "knowhowCardIds": ["KH-OTHER-CARD-1"]}
    ledger = [publish_event(CARD, "2026-11-18T10:00:00Z")]
    total = loop_metrics.build_report(chat, ledger, [], salt="t")["total"]
    assert total["answered"] == 1
    assert total["linked"] == 0


def test_new_columns_render_and_output_has_no_raw_origin_or_question():
    ledger = [{"kind": "candidate", "candidateId": "c1", "submittedAt": 1795_000_000, "intakeKind": "not_found",
               "originRef": {"id": _origin(SYNTHETIC_MESSAGE), "revision": 1}}]
    report = loop_metrics.build_report([], ledger, [], salt="t")
    markdown = loop_metrics.render_markdown(report)
    assert "候補（未回答と照合）" in markdown
    assert "AI案 作り直し" in markdown
    assert "AI案由来の判断" in markdown
    assert _origin(SYNTHETIC_MESSAGE) not in markdown
    assert SYNTHETIC_MESSAGE not in markdown
    assert _origin(SYNTHETIC_MESSAGE) not in json.dumps(report, ensure_ascii=False, default=str)
