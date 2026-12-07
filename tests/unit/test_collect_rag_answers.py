"""scripts/eval/collect_rag_answers.py の、AWS に触れない部分のテスト。"""
import importlib.util
import json
import os
import tempfile
from pathlib import Path

import pytest

BASE = os.path.normpath(os.path.join(os.path.dirname(__file__), "../.."))


@pytest.fixture
def work_dir():
    """一時フォルダ（リポジトリの外）。pytest の tmp_path は、手元の Windows では権限の都合で使えないことがある。"""
    with tempfile.TemporaryDirectory() as name:
        yield Path(name)


@pytest.fixture(scope="module")
def collector():
    path = os.path.join(BASE, "scripts", "eval", "collect_rag_answers.py")
    spec = importlib.util.spec_from_file_location("collect_rag_answers", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_bundled_questions_load_and_have_unique_ids(collector):
    path = collector.Path(BASE) / "scripts" / "eval" / "citation_format_questions.jsonl"
    questions = collector.load_questions(path)
    assert len(questions) >= 20
    assert len({item["id"] for item in questions}) == len(questions)
    # 種類が偏らないこと（一覧・どこに書いてあるか・手順・資料に無いはずの質問 など）
    assert len({item.get("kind") for item in questions}) >= 8


def test_load_questions_rejects_missing_fields_and_duplicates(collector, work_dir):
    missing = work_dir / "missing.jsonl"
    missing.write_text(json.dumps({"id": "a"}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError):
        collector.load_questions(missing)
    duplicated = work_dir / "dup.jsonl"
    duplicated.write_text("\n".join(json.dumps({"id": "a", "question": "q"}) for _ in range(2)), encoding="utf-8")
    with pytest.raises(ValueError):
        collector.load_questions(duplicated)


def test_output_dir_must_be_outside_git_tracked_tree(collector, work_dir):
    repo = collector.REPO_ROOT
    assert collector.is_safe_output_dir(work_dir) is True
    assert collector.is_safe_output_dir(repo / ".private-knowhow" / "answers") is True
    assert collector.is_safe_output_dir(repo / ".eval-real-questions" / "x") is True
    assert collector.is_safe_output_dir(repo / "docs" / "answers") is False
    assert collector.is_safe_output_dir(repo) is False


def test_event_carries_user_only_in_claims_and_passes_filters(collector):
    event = collector.build_event(
        {"id": "a", "question": "溶接の基準を教えて", "filters": {"category": ["std"]}, "omitNotices": True},
        "eval-citation-format",
    )
    body = json.loads(event["body"])
    assert event["httpMethod"] == "POST"
    assert event["requestContext"]["authorizer"]["claims"] == {"sub": "eval-citation-format"}
    # userId は本文に入れない（Lambda は JWT のクレームから取る）
    assert "userId" not in body
    assert body == {"query": "溶接の基準を教えて", "mode": "normal", "filters": {"category": ["std"]}, "omitNotices": True}


def test_parse_response_handles_proxy_shape(collector):
    payload = json.dumps({"statusCode": 200, "body": json.dumps({"responseType": "pages", "content": "x"})}).encode()
    assert collector.parse_response(payload) == (200, {"responseType": "pages", "content": "x"})
    assert collector.parse_response(json.dumps({"statusCode": 500}).encode()) == (500, {})


def test_refuses_non_validation_function_and_tracked_output_before_touching_aws(collector, work_dir, capsys):
    # どちらも boto3 を読み込む前に止まる
    assert collector.main(["--function-name", "rag-dev", "--out", str(work_dir)]) == 2
    assert collector.main(["--function-name", "rag-itai", "--out", str(collector.REPO_ROOT / "docs" / "x")]) == 2
    captured = capsys.readouterr()
    assert "検証用の環境" in captured.err
    assert "Git 管理外" in captured.err
