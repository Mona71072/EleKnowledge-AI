import importlib.util
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from boto3.dynamodb.types import TypeDeserializer
from botocore.exceptions import ClientError


ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"
sys.path.insert(0, str(RAG_DIR))


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, RAG_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


research_api = _load_module("research_api_test", "research_api.py")
research_job_store = _load_module("research_job_store_test", "research_job_store.py")
research_request = _load_module("research_request_test", "research_request.py")
_deserializer = TypeDeserializer()


def _unpack(item):
    return {key: _deserializer.deserialize(value) for key, value in item.items()}


def _event(method="GET", path="/dev/rag/research/quota", user_id="user-1", body=None, groups="admin"):
    """既定は管理者（調査 API は管理者だけ）。groups=None でグループのクレーム無し。"""
    claims = {"sub": user_id}
    if groups is not None:
        claims["cognito:groups"] = groups
    return {
        "httpMethod": method,
        "path": path,
        "body": json.dumps(body) if body is not None else None,
        "requestContext": {"authorizer": {"claims": claims}},
    }


def test_normalize_research_request_discards_client_user_id():
    result = research_request.normalize_research_request({
        "query": "  compare models ",
        "clientRequestId": "550E8400-E29B-41D4-A716-446655440000",
        "filters": {"category": [" spec ", "drawing"], "modelType": " AXIEZ "},
        "userId": "untrusted",
    })

    assert result == {
        "query": "compare models",
        "clientRequestId": "550e8400-e29b-41d4-a716-446655440000",
        "filters": {"category": ["spec", "drawing"], "modelType": "AXIEZ"},
        "sources": ["document"],
    }


@pytest.mark.parametrize("body", [
    None,
    {"query": " ", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"},
    {"query": "x" * 2001, "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"},
    {"query": "question", "clientRequestId": "invalid"},
    {"query": "question", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000", "filters": {"bad": 1}},
])
def test_rejects_invalid_research_requests(body):
    with pytest.raises(ValueError):
        research_request.normalize_research_request(body)


def test_reservation_is_atomic_and_uses_jst_calendar_day():
    now = datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc)
    items = research_job_store.build_reservation_transaction(
        table_name="research-jobs",
        user_id="user-1",
        client_request_id="request-1",
        job_id="job-1",
        session_id="session-1",
        user_message_id="message-1",
        filters={},
        now=now,
    )

    assert len(items) == 5
    assert items[0]["Put"]["ConditionExpression"] == "attribute_not_exists(pk) OR expiresAt <= :now"
    assert "#count < :limit" in items[1]["Update"]["ConditionExpression"]
    assert "#count < :limit" in items[2]["Update"]["ConditionExpression"]
    assert items[3]["Put"]["ConditionExpression"] == "attribute_not_exists(pk)"
    assert items[4]["Put"]["ConditionExpression"] == "attribute_not_exists(pk)"
    assert items[1]["Update"]["Key"]["pk"]["S"] == "QUOTA#user-1#2026-11-03"
    assert items[4]["Put"]["Item"]["status"]["S"] == "queued"
    assert "createdAt" in items[4]["Put"]["Item"]
    assert "query" not in items[4]["Put"]["Item"]


def test_clarify_transaction_saves_request_question_and_answer_atomically():
    payload = {"sessionId": "s1", "userMessageId": "m-a", "aiMessageId": "m-z",
               "responseType": "clarify", "clarifyQuestions": ["機種は？"], "content": "教えてください"}
    items = research_job_store.build_clarify_transaction(
        table_name="research-jobs", chatlogs_table_name="chatlogs",
        user_id="u1", client_request_id="request-1", payload=payload,
        request_ttl=123, question={"sessionId": "s1", "messageId": "m-a", "role": "user"},
        answer={"sessionId": "s1", "messageId": "m-z", "role": "assistant"},
    )

    assert len(items) == 3
    assert [next(iter(item)) for item in items] == ["Put", "Put", "Put"]
    puts = [item["Put"] for item in items]
    assert [item["TableName"] for item in puts] == ["research-jobs", "chatlogs", "chatlogs"]
    assert all(item["ConditionExpression"] == "attribute_not_exists(pk)" for item in (puts[0],))
    assert puts[1]["ConditionExpression"] == "attribute_not_exists(sessionId) AND attribute_not_exists(messageId)"
    assert puts[2]["ConditionExpression"] == puts[1]["ConditionExpression"]
    request = _unpack(puts[0]["Item"])
    assert request == {"pk": "REQ#u1#request-1", "kind": "clarify", "ttl": 123,
                       "clarify": json.dumps(payload, ensure_ascii=False)}


def test_clarify_incomplete_existing_request_keeps_retryable_503():
    response = research_api._replay_request(
        _FakeJobsTable(), {"pk": "REQ#u1#r1", "kind": "clarify"}, "u1", {},
    )

    assert response["statusCode"] == 503
    assert json.loads(response["body"])["error"] == "ResearchUnavailable"


def test_queued_failure_compensates_quota_and_owns_lock_conditionally():
    items = research_job_store.build_queued_failure_transaction(
        table_name="research-jobs", user_id="user-1", job_id="job-1",
        now=datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc),
        error_code="DispatchFailed",
    )

    # ロックはトランザクションの外で、自分のジョブのものだけを消す（指摘 3。test_failure_and_refund_... を参照）
    assert len(items) == 2
    assert "#status = :queued AND #refunded = :false" in items[0]["Update"]["ConditionExpression"]
    assert items[1]["Update"]["UpdateExpression"] == "ADD #count :minus"


def test_worker_claim_is_guarded_by_queued_state_dispatch_time_and_active_lock():
    items = research_job_store.build_claim_transaction(
        table_name="research-jobs", user_id="user-1", job_id="job-1",
        lease_token="lease-1", now=datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc),
    )

    assert len(items) == 2
    assert "#status = :queued AND dispatchDeadline >= :now" in items[0]["Update"]["ConditionExpression"]
    assert items[1]["ConditionCheck"]["ConditionExpression"] == "jobId = :job"
    values = _unpack(items[0]["Update"]["ExpressionAttributeValues"])
    assert values[":running"] == "running"
    assert values[":lease"] == "lease-1"


def test_progress_update_requires_own_running_lease():
    update = research_job_store.build_progress_update(
        table_name="research-jobs", job_id="job-1", lease_token="lease-1",
        stage="searching", progress={"step": 2, "searchesDone": 1, "searchesTotal": 3},
        now=datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc), poll_after_ms=5000,
    )

    assert update["ConditionExpression"] == "#status = :running AND #lease = :lease"
    values = _unpack(update["ExpressionAttributeValues"])
    assert values[":stage"] == "searching"
    assert values[":poll"] == 5000


def test_completion_saves_answer_and_releases_lock_in_one_transaction():
    items = research_job_store.build_completion_transaction(
        table_name="research-jobs", chatlogs_table_name="chatlogs",
        user_id="user-1", job_id="job-1", lease_token="lease-1",
        message={"sessionId": "session-1", "messageId": "research-job-1", "userId": "user-1"},
        now=datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc),
        progress={"step": 6, "totalSteps": 6},
        research={"claims": [], "searchCount": 3, "evidence": [{"score": 0.81}]},
    )

    assert len(items) == 3
    assert items[0]["Put"]["TableName"] == "chatlogs"
    assert items[1]["Update"]["ConditionExpression"] == "#status = :running AND #lease = :lease"
    assert items[2]["Delete"]["ConditionExpression"] == "jobId = :job"
    values = _unpack(items[1]["Update"]["ExpressionAttributeValues"])
    assert values[":completed"] == "completed"
    assert values[":result"]["searchCount"] == 3
    assert values[":result"]["evidence"][0]["score"] == _deserializer.deserialize(
        items[1]["Update"]["ExpressionAttributeValues"][":result"]["M"]["evidence"]["L"][0]["M"]["score"]
    )


def test_running_failure_refunds_reservation_day_not_current_day():
    items = research_job_store.build_running_failure_transaction(
        table_name="research-jobs", user_id="user-1", job_id="job-1",
        lease_token="lease-1", quota_day="2026-11-03",
        now=datetime(2026, 11, 4, 1, 0, tzinfo=timezone.utc), error_code="Timeout",
    )

    assert items[1]["Update"]["Key"]["pk"]["S"] == "QUOTA#user-1#2026-11-03"
    assert items[0]["Update"]["ConditionExpression"] == "#status = :running AND #lease = :lease AND #refunded = :false"


def test_stale_queued_job_is_failed_and_refunded_to_reserved_day():
    table = Mock()
    table.name = "research-jobs"
    job = {
        "jobId": "job-1", "userId": "user-1", "status": "queued",
        "dispatchDeadline": 1, "quotaDay": "2026-11-02",
    }
    table.get_item.side_effect = [{"Item": job}, {"Item": {**job, "status": "failed"}}]

    with (
        patch.object(research_api.boto3, "client", return_value=Mock()),
        patch.object(research_api.research_job_store, "fail_queued_research_job") as fail,
    ):
        result = research_api._job_response(table, "job-1", {}, "user-1")

    fail.assert_called_once()
    assert fail.call_args.kwargs["quota_day"] == "2026-11-02"
    assert result["statusCode"] == 200
    assert json.loads(result["body"])["status"] == "failed"


@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "off"}, clear=False)
def test_feature_flag_off_hides_research_endpoints():
    result = research_api.lambda_handler(_event(), None)

    assert result["statusCode"] == 404
    assert json.loads(result["body"]) == {"error": "NotFound"}


@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "ENVIRONMENT": "prd"}, clear=False)
def test_non_dev_environment_cannot_enable_research_api():
    result = research_api.lambda_handler(_event(), None)

    assert result["statusCode"] == 404
    assert json.loads(result["body"]) == {"error": "NotFound"}


@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta"}, clear=False)
def test_research_api_requires_cognito_sub():
    result = research_api.lambda_handler(_event(user_id=""), None)

    assert result["statusCode"] == 401


@pytest.mark.parametrize("groups", [None, "", "keyman", "keyman,viewer", ["keyman"], "[keyman users]", "administrator"])
@pytest.mark.parametrize("method, path, body", [
    ("GET", "/dev/rag/research/quota", None),
    ("POST", "/dev/rag/research", {"query": "点検の手順は"}),
    ("GET", "/dev/rag/research/job-1", None),
])
@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "RESEARCH_JOBS_TABLE": "jobs"}, clear=False)
def test_non_admin_gets_403_on_every_route_before_any_table_access(groups, method, path, body):
    """#195 の合意: 調査 API 全体が管理者だけ。認証済みでも管理者でなければ、表にもワーカーにも触れない。"""
    event = _event(method=method, path=path, body=body, groups=groups)
    event["resource"] = "/rag/research/{jobId}" if path.endswith("job-1") else path.replace("/dev", "")
    event["pathParameters"] = {"jobId": "job-1"} if path.endswith("job-1") else None
    with patch.object(research_api, "_dispatch_authenticated_request") as dispatch:
        result = research_api.lambda_handler(event, None)

    assert result["statusCode"] == 403
    payload = json.loads(result["body"])
    assert payload["error"] == "FeatureUnavailable"
    assert "管理者" in payload["message"]
    dispatch.assert_not_called()


@pytest.mark.parametrize("groups", ["admin", "keyman,admin", ["admin"], "[admin users]"])
@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "RESEARCH_JOBS_TABLE": "jobs"}, clear=False)
def test_admin_reaches_the_api(groups):
    with patch.object(research_api, "_dispatch_authenticated_request", return_value={"statusCode": 200}) as dispatch:
        result = research_api.lambda_handler(_event(groups=groups), None)

    assert result["statusCode"] == 200
    dispatch.assert_called_once()


@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "RESEARCH_JOBS_TABLE": "jobs",
                           "ADMIN_GROUP_NAME": "ops"}, clear=False)
def test_admin_group_name_comes_from_the_environment():
    with patch.object(research_api, "_dispatch_authenticated_request", return_value={"statusCode": 200}):
        assert research_api.lambda_handler(_event(groups="ops"), None)["statusCode"] == 200
        assert research_api.lambda_handler(_event(groups="admin"), None)["statusCode"] == 403


def test_request_body_cannot_claim_admin():
    """SECURITY: 本文に管理者らしき値を入れても通らない（見るのは検証済みのクレームだけ）。"""
    body = {"query": "点検", "isAdmin": True, "groups": ["admin"], "cognito:groups": "admin"}
    with patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "RESEARCH_JOBS_TABLE": "jobs"}, clear=False):
        with patch.object(research_api, "_dispatch_authenticated_request") as dispatch:
            result = research_api.lambda_handler(
                _event(method="POST", path="/dev/rag/research", body=body, groups="keyman"), None)

    assert result["statusCode"] == 403
    dispatch.assert_not_called()


def test_daily_quota_uses_jst_and_returns_next_midnight():
    table = Mock()
    table.get_item.return_value = {"Item": {"count": 4}}
    quota = research_api.get_daily_quota(
        table, "user-1", datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc)
    )

    table.get_item.assert_called_once_with(
        Key={"pk": "QUOTA#user-1#2026-11-03"}, ConsistentRead=True
    )
    assert quota == {
        "limit": 10,
        "used": 4,
        "remaining": 6,
        "resetsAt": "2026-11-04T00:00:00+09:00",
    }


def test_reservation_fallback_classifies_live_lock_when_cancellation_reasons_missing():
    now = datetime.now(timezone.utc)
    table = Mock()
    table.get_item.side_effect = [
        {},
        {"Item": {"jobId": "other-job", "expiresAt": int(now.timestamp()) + 60}},
    ]

    response = research_api.classify_reservation_conflict(
        table, "user-1", "550e8400-e29b-41d4-a716-446655440000", now, {},
    )

    assert response["statusCode"] == 409
    assert json.loads(response["body"])["error"] == "ResearchAlreadyRunning"


def test_reservation_fallback_classifies_daily_attempt_limit():
    now = datetime.now(timezone.utc)
    table = Mock()
    table.get_item.side_effect = [
        {}, {}, {"Item": {"count": 2}},
        {"Item": {"count": research_job_store.DAILY_ATTEMPT_LIMIT}},
    ]

    response = research_api.classify_reservation_conflict(
        table, "user-1", "550e8400-e29b-41d4-a716-446655440000", now, {},
    )

    assert response["statusCode"] == 429
    assert json.loads(response["body"])["error"] == "DailyAttemptLimitExceeded"


def test_reservation_failure_log_records_codes_but_not_identifiers(capsys):
    error = ClientError({
        "Error": {"Code": "TransactionCanceledException", "Message": "private detail"},
        "CancellationReasons": [{"Code": "ConditionalCheckFailed"}, {"Code": "None"}],
    }, "TransactWriteItems")

    research_api._log_reservation_failure(error)

    event = json.loads(capsys.readouterr().out)
    assert event == {
        "event": "research_reservation_failed",
        "errorCode": "TransactionCanceledException",
        "cancellationReasons": ["ConditionalCheckFailed", "None"],
    }
    assert "private detail" not in json.dumps(event)


@patch.dict("os.environ", {
    "RESEARCH_MODE_ENABLED": "beta",
    "RESEARCH_JOBS_TABLE": "research-jobs-test",
    "CHATLOGS_TABLE": "chatlogs-test",
    "RESEARCH_WORKER_FUNCTION": "rag-research-worker-dev",
}, clear=False)
def test_post_reserves_job_saves_question_and_dispatches_job_id_only():
    jobs_table = Mock(name="research-jobs-test")
    jobs_table.name = "research-jobs-test"
    chatlogs_table = Mock()
    dynamodb_resource = Mock()
    dynamodb_resource.Table.return_value = chatlogs_table
    dynamodb_client = Mock()
    lambda_client = Mock()
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "session-1",
        generate_message_id=lambda: "message-1",
        get_chat_history=lambda *args, **kwargs: [],
        needs_clarify=lambda *args, **kwargs: (False, []),
        owns_session=lambda *args, **kwargs: True,
        _fallback_session_title=lambda query: query[:50],
        chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *args: {}),
    )
    body = {
        "query": "compare these models",
        "clientRequestId": "550e8400-e29b-41d4-a716-446655440000",
    }

    with (
        patch.object(research_api, "_load_rag_app", return_value=fake_app),
        patch.object(research_api, "_get_request_record", return_value=None),
        patch.object(research_api.boto3, "resource", return_value=dynamodb_resource),
        patch.object(research_api.boto3, "client", return_value=lambda_client),
        patch.object(research_api.research_job_store, "reserve_research_job") as api_reserve,
        patch.object(research_api, "get_daily_quota", return_value={"limit": 10, "used": 1, "remaining": 9, "resetsAt": "later"}),
    ):
        result = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body),
            {}, "user-1", jobs_table, dynamodb_client,
        )

    payload = json.loads(result["body"])
    assert result["statusCode"] == 202
    assert payload["status"] == "queued"
    assert payload["quota"]["remaining"] == 9
    saved = chatlogs_table.put_item.call_args.kwargs["Item"]
    assert saved["content"] == "compare these models"
    assert saved["researchJobId"] == payload["jobId"]
    lambda_client.invoke.assert_called_once()
    assert json.loads(lambda_client.invoke.call_args.kwargs["Payload"]) == {"jobId": payload["jobId"]}
    api_reserve.assert_called_once()


@patch.dict("os.environ", {
    "RESEARCH_MODE_ENABLED": "beta",
    "RESEARCH_JOBS_TABLE": "research-jobs-test",
    "CHATLOGS_TABLE": "chatlogs-test",
    "RESEARCH_WORKER_FUNCTION": "rag-research-worker-dev",
}, clear=False)
@pytest.mark.parametrize("filters, expected_filter, expected_response", [
    ({}, "AXIEZ-LINKs", "AXIEZ-LINKs"),
    ({"modelType": "NEXCUBE"}, "NEXCUBE", None),
])
def test_post_reads_the_model_from_the_question_like_the_normal_mode(filters, expected_filter, expected_response):
    """2026-11-13 itai 決定: じっくりでも質問の 1 機種の呼び名で絞り込み、modelFromQuestion で返す。"""
    jobs_table = Mock(name="research-jobs-test")
    jobs_table.name = "research-jobs-test"
    chatlogs_table = Mock()
    dynamodb_resource = Mock()
    dynamodb_resource.Table.return_value = chatlogs_table
    seen = {}
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "session-1",
        generate_message_id=lambda: "message-1",
        get_chat_history=lambda *args, **kwargs: [],
        needs_clarify=lambda query, filters, history: (seen.update(clarify=dict(filters or {})) or (False, [])),
        owns_session=lambda *args, **kwargs: True,
        _fallback_session_title=lambda query: query[:50],
        chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *args: {}),
    )
    body = {
        "query": "リンクスの防火区画貫通部措置を調べて",
        "clientRequestId": "550e8400-e29b-41d4-a716-446655440000",
        "filters": filters,
    }
    with (
        patch.object(research_api, "_load_rag_app", return_value=fake_app),
        patch.object(research_api, "_get_request_record", return_value=None),
        patch.object(research_api.boto3, "resource", return_value=dynamodb_resource),
        patch.object(research_api.boto3, "client", return_value=Mock()),
        patch.object(research_api.research_job_store, "reserve_research_job") as reserve,
        patch.object(research_api, "get_daily_quota", return_value={"limit": 10, "used": 1, "remaining": 9, "resetsAt": "later"}),
    ):
        result = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, Mock(),
        )
    payload = json.loads(result["body"])
    assert result["statusCode"] == 202
    assert payload["modelFromQuestion"] == expected_response
    assert seen["clarify"]["modelType"] == expected_filter
    assert reserve.call_args.kwargs["filters"]["modelType"] == expected_filter
    assert chatlogs_table.put_item.call_args.kwargs["Item"]["queryFilters"]["modelType"] == expected_filter


# ---------------------------------------------------------------- Codex 差分レビュー（10e57172）の指摘

def test_deleted_answer_is_not_returned_by_job_status():
    """指摘 1: 会話を消した後は、完了したジョブの状態取得でも回答の本文を返さない。"""
    table = Mock()
    table.name = "research-jobs"
    job = {"jobId": "job-1", "userId": "user-1", "status": "completed", "sessionId": "s1",
           "resultMessageId": "m1_research"}
    table.get_item.return_value = {"Item": job}
    chatlogs = Mock()
    chatlogs.get_item.return_value = {"Item": {
        "messageId": "m1_research", "userId": "user-1", "role": "assistant", "content": "回答の本文",
        "deleted": True, "ttl": 4102444800,
    }}
    resource = Mock()
    resource.Table.return_value = chatlogs
    with (
        patch.dict("os.environ", {"CHATLOGS_TABLE": "chatlogs"}, clear=False),
        patch.object(research_api.boto3, "resource", return_value=resource),
        patch.object(research_api.boto3, "client", return_value=Mock()),
    ):
        result = research_api._job_response(table, "job-1", {}, "user-1")

    payload = json.loads(result["body"])
    assert result["statusCode"] == 200
    assert "message" not in payload
    assert "回答の本文" not in result["body"]


def test_completion_checks_that_the_question_row_is_not_deleted():
    """指摘 1: 実行中に会話が消されたら、回答を保存しない（質問の行の削除の印をトランザクションで確かめる）。"""
    items = research_job_store.build_completion_transaction(
        table_name="research-jobs", chatlogs_table_name="chatlogs",
        user_id="user-1", job_id="job-1", lease_token="lease-1",
        message={"sessionId": "session-1", "messageId": "m1_research", "userId": "user-1"},
        now=datetime(2026, 11, 2, 15, 30, tzinfo=timezone.utc),
        progress={"step": 6, "totalSteps": 6}, research={},
        question_message_id="m1",
    )

    checks = [item["ConditionCheck"] for item in items if "ConditionCheck" in item]
    assert len(checks) == 1
    check = checks[0]
    assert check["TableName"] == "chatlogs"
    assert _unpack(check["Key"]) == {"sessionId": "session-1", "messageId": "m1"}
    assert "attribute_exists(messageId)" in check["ConditionExpression"]
    assert "#del = :false" in check["ConditionExpression"]


@patch.dict("os.environ", {
    "RESEARCH_MODE_ENABLED": "beta",
    "RESEARCH_JOBS_TABLE": "research-jobs-test",
    "CHATLOGS_TABLE": "chatlogs-test",
    "RESEARCH_WORKER_FUNCTION": "rag-research-worker-dev",
}, clear=False)
@pytest.mark.parametrize("stored_mode, status, error", [
    ("law", 409, "SessionModeMismatch"),
    (None, 404, "NotFound"),
])
def test_post_rejects_a_session_of_another_mode_before_saving(stored_mode, status, error):
    """指摘 2: 通常の RAG API と同じく、法令の会話に通常モードの行を混ぜない。"""
    saved = []
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "session-new",
        generate_message_id=lambda: "message-1",
        owns_session=lambda *args, **kwargs: True,
        get_session_rag_mode=lambda session_id: stored_mode,
        get_chat_history=lambda *args, **kwargs: [],
        needs_clarify=lambda *args, **kwargs: (True, ["機種は？"]),
        build_clarify_content=lambda questions: "教えてください",
        _fallback_session_title=lambda query: query[:50],
        save_message_to_dynamodb=lambda **kwargs: saved.append(kwargs) or "id",
    )
    body = {"query": "異音がする", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000",
            "sessionId": "law-session"}
    with (
        patch.object(research_api, "_load_rag_app", return_value=fake_app),
        patch.object(research_api, "_get_request_record", return_value=None),
        patch.object(research_api.research_job_store, "reserve_research_job") as reserve,
    ):
        result = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", Mock(), Mock(),
        )

    assert result["statusCode"] == status
    assert json.loads(result["body"])["error"] == error
    assert saved == []
    reserve.assert_not_called()


@pytest.mark.parametrize("owned, stored_mode", [(False, None), (True, None)])
def test_post_unavailable_session_returns_same_safe_reason(owned, stored_mode):
    fake_app = SimpleNamespace(
        owns_session=Mock(return_value=owned),
        get_session_rag_mode=Mock(return_value=stored_mode),
    )
    body = {"query": "異音がする", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000",
            "sessionId": "private-session"}
    with (
        patch.object(research_api, "_load_rag_app", return_value=fake_app),
        patch.object(research_api, "_get_request_record", return_value=None),
    ):
        result = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", Mock(), Mock(),
        )

    assert result["statusCode"] == 404
    assert json.loads(result["body"]) == {"error": "NotFound", "reason": "ResearchSessionUnavailable"}
    if not owned:
        fake_app.get_session_rag_mode.assert_not_called()


class _FakeJobsTable:
    """research-jobs の GetItem・条件付き PutItem・UpdateItem・DeleteItem だけを真似る。"""

    name = "research-jobs-test"

    def __init__(self):
        self.items = {}

    def get_item(self, Key, ConsistentRead=False):
        item = self.items.get(Key["pk"])
        return {"Item": dict(item)} if item else {}

    def put_item(self, Item, ConditionExpression=None):
        if ConditionExpression == "attribute_not_exists(pk)" and Item["pk"] in self.items:
            raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "PutItem")
        self.items[Item["pk"]] = dict(Item)

    def update_item(self, Key, UpdateExpression, ExpressionAttributeNames, ExpressionAttributeValues):
        assert UpdateExpression == "SET #clarify = :clarify"
        self.items[Key["pk"]][ExpressionAttributeNames["#clarify"]] = ExpressionAttributeValues[":clarify"]

    def delete_item(self, Key):
        self.items.pop(Key["pk"], None)


class _FakeClarifyTransactionClient:
    """Small atomic TransactWriteItems double for the request API tests."""

    def __init__(self, jobs_table, chatlogs, cancel=False):
        self.jobs_table = jobs_table
        self.chatlogs = chatlogs
        self.cancel = cancel
        self.transactions = []

    def transact_write_items(self, TransactItems):
        rows = [operation["Put"] for operation in TransactItems]
        decoded = [(row["TableName"], _unpack(row["Item"])) for row in rows]
        if self.cancel or any(
            (table == self.jobs_table.name and item["pk"] in self.jobs_table.items)
            or (table != self.jobs_table.name and (item["sessionId"], item["messageId"]) in self.chatlogs.rows)
            for table, item in decoded
        ):
            raise ClientError({"Error": {"Code": "TransactionCanceledException"}}, "TransactWriteItems")
        self.transactions.append(TransactItems)
        for table, item in decoded:
            if table == self.jobs_table.name:
                self.jobs_table.items[item["pk"]] = item
            else:
                self.chatlogs.rows[(item["sessionId"], item["messageId"])] = item


@patch.dict("os.environ", {
    "RESEARCH_MODE_ENABLED": "beta",
    "RESEARCH_JOBS_TABLE": "research-jobs-test",
    "CHATLOGS_TABLE": "chatlogs-test",
    "RESEARCH_WORKER_FUNCTION": "rag-research-worker-dev",
}, clear=False)
def test_clarify_retry_with_the_same_client_request_id_returns_the_first_result():
    """指摘 5: 聞き返しでも clientRequestId を記録し、再送では会話を作り直さず最初の結果を返す。"""
    message_ids = iter(["m2", "m1", "m4", "m3"])
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "session-1",
        generate_message_id=lambda: next(message_ids),
        owns_session=lambda *args, **kwargs: True,
        get_chat_history=lambda *args, **kwargs: [],
        needs_clarify=lambda *args, **kwargs: (True, ["機種は？"]),
        build_clarify_content=lambda questions: "教えてください",
        _fallback_session_title=lambda query: query[:50],
        chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *args: {
            "metricDay": "2026-11-03", "metricDayShard": "2026-11-03#1",
        }),
    )
    jobs_table = _FakeJobsTable()
    body = {"query": "異音がする", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"}
    chatlogs = Mock()
    chatlogs.rows = {}
    chatlogs.get_item.return_value = {"Item": {"messageId": "m2", "userId": "user-1", "ttl": 4102444800}}
    resource = Mock()
    resource.Table.return_value = chatlogs
    transaction_client = _FakeClarifyTransactionClient(jobs_table, chatlogs)
    with (
        patch.object(research_api, "_load_rag_app", return_value=fake_app),
        patch.object(research_api.research_job_store, "reserve_research_job") as reserve,
        patch.object(research_api.boto3, "resource", return_value=resource),
    ):
        first = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, transaction_client)
        second = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, transaction_client)
        # 会話を消した後の再送では、聞き返しの本文を返さない（行が無い・TTL 切れ・他人の行も同じ）
        chatlogs.get_item.return_value = {"Item": {"messageId": "m2", "userId": "user-1", "deleted": True}}
        after_delete = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, transaction_client)
        gone = []
        for row in ({}, {"Item": {"messageId": "m2", "userId": "user-1", "ttl": int(time.time())}},
                    {"Item": {"messageId": "m2", "userId": "user-2", "ttl": 4102444800}}):
            chatlogs.get_item.return_value = row
            gone.append(research_api._handle_post(
                _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, transaction_client))

    assert first["statusCode"] == 200 and second["statusCode"] == 200
    assert json.loads(second["body"]) == json.loads(first["body"])
    assert json.loads(first["body"])["sessionId"] == "session-1"
    assert json.loads(first["body"])["userMessageId"] == "m1"
    assert json.loads(first["body"])["aiMessageId"] == "m2"
    assert chatlogs.get_item.call_args.kwargs["Key"] == {"sessionId": "session-1", "messageId": "m2"}
    assert after_delete["statusCode"] == 404 and "教えてください" not in after_delete["body"]
    assert all(r["statusCode"] == 404 and "教えてください" not in r["body"] for r in gone)
    assert len(chatlogs.rows) == 2
    assert len(transaction_client.transactions) == 1
    reserve.assert_not_called()


@patch.dict("os.environ", {"RESEARCH_MODE_ENABLED": "beta", "RESEARCH_JOBS_TABLE": "research-jobs-test",
                           "CHATLOGS_TABLE": "chatlogs-test"}, clear=False)
def test_clarify_transaction_conflict_without_request_returns_retryable_503():
    """質問・REQ・回答は一括で失敗し、REQを再読できなければ再試行可能な503を返す。"""
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "session-1",
        generate_message_id=iter(["m1", "m2"]).__next__,
        owns_session=lambda *args, **kwargs: True,
        get_chat_history=lambda *args, **kwargs: [],
        needs_clarify=lambda *args, **kwargs: (True, ["機種は？"]),
        build_clarify_content=lambda questions: "教えてください",
        _fallback_session_title=lambda query: query[:50],
        chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *args: {}),
    )
    jobs_table = _FakeJobsTable()
    chatlogs = Mock()
    chatlogs.rows = {}
    transaction_client = _FakeClarifyTransactionClient(jobs_table, chatlogs, cancel=True)
    body = {"query": "異音がする", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"}
    with patch.object(research_api, "_load_rag_app", return_value=fake_app):
        result = research_api._handle_post(
            _event("POST", "/dev/rag/research", body=body), {}, "user-1", jobs_table, transaction_client)

    assert result["statusCode"] == 503
    assert json.loads(result["body"])["error"] == "ResearchUnavailable"
    assert jobs_table.items == {}
    assert chatlogs.rows == {}


class _LockedByAnotherJobClient:
    """ACTIVE のロックを後続のジョブ B が持っている状態の DynamoDB クライアント。"""

    def __init__(self):
        self.transactions = []
        self.deletes = []

    def transact_write_items(self, TransactItems):
        for item in TransactItems:
            operation = next(iter(item.values()))
            if operation["Key"]["pk"]["S"].startswith("ACTIVE#"):
                raise ClientError({"Error": {"Code": "TransactionCanceledException"}}, "TransactWriteItems")
        self.transactions.append(TransactItems)

    def delete_item(self, **kwargs):
        self.deletes.append(kwargs)
        raise ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "DeleteItem")


@pytest.mark.parametrize("fail, extra", [
    ("fail_running_research_job", {"lease_token": "lease-a", "quota_day": "2026-11-03"}),
    ("fail_queued_research_job", {"quota_day": "2026-11-03"}),
])
def test_failure_and_refund_do_not_depend_on_the_next_jobs_lock(fail, extra):
    """指摘 3: 時間切れのジョブ A の失敗と返金は、後続のジョブ B のロックがあっても成り立つ（B のロックは消さない）。"""
    client = _LockedByAnotherJobClient()
    getattr(research_job_store, fail)(
        client, table_name="research-jobs", user_id="user-1", job_id="job-a",
        now=datetime(2026, 11, 4, 1, 0, tzinfo=timezone.utc), error_code="Timeout", **extra,
    )

    assert len(client.transactions) == 1
    keys = [next(iter(item.values()))["Key"]["pk"]["S"] for item in client.transactions[0]]
    assert keys == ["JOB#job-a", "QUOTA#user-1#2026-11-03"]
    assert len(client.deletes) == 1
    delete = client.deletes[0]
    assert delete["Key"] == {"pk": {"S": "ACTIVE#user-1"}}
    assert delete["ConditionExpression"] == "jobId = :job"
    assert delete["ExpressionAttributeValues"] == {":job": {"S": "job-a"}}


@pytest.mark.parametrize("fail, extra", [
    ("fail_running_research_job", {"lease_token": "lease-a", "quota_day": "2026-11-03"}),
    ("fail_queued_research_job", {"quota_day": "2026-11-03"}),
])
def test_failure_is_kept_when_the_lock_release_is_throttled(fail, extra, capsys):
    """失敗の確定と返金が済んだ後、ロックの解除だけが失敗しても例外にしない（ロックは期限で上書きされる）。"""
    from botocore.exceptions import ReadTimeoutError

    for error, code in (
        (ClientError({"Error": {"Code": "ProvisionedThroughputExceededException"}}, "DeleteItem"),
         "ProvisionedThroughputExceededException"),
        (ReadTimeoutError(endpoint_url="https://dynamodb.example"), "ReadTimeoutError"),
    ):
        client = Mock()
        client.delete_item.side_effect = error
        getattr(research_job_store, fail)(
            client, table_name="research-jobs", user_id="user-1", job_id="job-a",
            now=datetime(2026, 11, 4, 1, 0, tzinfo=timezone.utc), error_code="Timeout", **extra,
        )

        client.transact_write_items.assert_called_once()
        client.delete_item.assert_called_once()
        logged = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
        assert logged == {"event": "research_active_lock_release_failed", "errorCode": code}
