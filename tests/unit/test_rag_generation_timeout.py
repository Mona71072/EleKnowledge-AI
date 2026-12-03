"""同期の回答の生成: 読み取りの時間切れでやり直さない（2026-12-03）。

既定は期限なし（読み取りの期限 25 秒のまま・残り時間で打ち切らない）。GENERATION_DEADLINE_SECONDS を
指定した時だけ、読み取りの期限を期限までの残りに合わせて短くし、再試行も残り時間の中だけにする。
"""
import json
import time

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, ReadTimeoutError

QUESTION = "秘密の質問ZQX"


def _read_timeout():
    return ReadTimeoutError(endpoint_url="https://bedrock-runtime.ap-northeast-1.amazonaws.com")


def _client_error(code, status, op="Converse"):
    return ClientError(
        {"Error": {"Code": code, "Message": "detail"}, "ResponseMetadata": {"HTTPStatusCode": status}},
        op,
    )


class _Client:
    """converse / invoke_model のどちらで呼ばれても、用意した結果を順に返す（例外なら送出）。"""

    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0

    def _next(self):
        self.calls += 1
        outcome = self.outcomes.pop(0) if self.outcomes else self.outcomes_last
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    outcomes_last = None

    def converse(self, **_kwargs):
        result = self._next()
        return result or {"output": {"message": {"content": [{"text": "本文"}]}}}

    def invoke_model(self, **_kwargs):
        result = self._next()

        class _Body:
            def read(self_inner):
                return json.dumps({"content": [{"type": "text", "text": "本文"}]}).encode()

        return result or {"body": _Body()}


@pytest.fixture
def gen(rag_app, monkeypatch):
    """同期の生成用クライアントを差し替え、作られた読み取りの期限を記録する。"""
    state = {"client": None, "timeouts": [], "sleeps": []}

    def factory(read_timeout):
        state["timeouts"].append(read_timeout)
        return state["client"]

    monkeypatch.setattr(rag_app, "_sync_generation_client", factory)
    monkeypatch.setattr(rag_app.time, "sleep", lambda s: state["sleeps"].append(s))
    monkeypatch.setattr(rag_app.random, "random", lambda: 0.5)
    return state


def _json_lines(output):
    return [json.loads(line) for line in output.strip().splitlines() if line.startswith("{")]


def _prepare_generation(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, "select_retrieval_results", lambda *a, **k: [])
    monkeypatch.setattr(rag_app, "build_claude_messages",
                        lambda *a, **k: [{"role": "user", "content": QUESTION}])


# ------------------------------------------------------------------ 読み取りの時間切れ
def _deadline(seconds):
    return None if seconds is None else time.monotonic() + seconds


@pytest.mark.parametrize("deadline_seconds", [None, 20])
@pytest.mark.parametrize("mode, kb_results", [
    ("normal", {"retrievalResults": []}),
    ("law", {"retrievalResults": [], "_lawSelectedResults": []}),
])
def test_read_timeout_is_not_retried_in_normal_and_law(rag_app, monkeypatch, gen, capsys, mode, kb_results,
                                                       deadline_seconds):
    _prepare_generation(rag_app, monkeypatch)
    gen["client"] = _Client([_read_timeout(), None])
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.generate_response_with_claude(
            QUESTION, kb_results, mode=mode, search_query=QUESTION,
            generation_deadline=_deadline(deadline_seconds),
        )
    assert gen["client"].calls == 1 and gen["sleeps"] == []
    output = capsys.readouterr().out
    line = next(l for l in _json_lines(output) if l["event"] == "generation_timeout")
    assert line["call"] == "answer" and line["retried"] is False and line["cause"] == "read_timeout"
    assert line["attempt"] == 1 and isinstance(line["elapsedMs"], int)
    assert line["deadlineSet"] is (deadline_seconds is not None)
    if deadline_seconds is None:
        assert line["readTimeoutSeconds"] == rag_app.SYNC_GENERATION_READ_TIMEOUT_SECONDS == 25
    assert QUESTION not in output


@pytest.mark.parametrize("deadline_seconds", [None, 20])
def test_knowhow_answer_read_timeout_is_not_retried(rag_app, gen, deadline_seconds):
    gen["client"] = _Client([_read_timeout(), None])
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app._generate_knowhow_text("system", [{"role": "user", "content": QUESTION}],
                                       generation_deadline=_deadline(deadline_seconds))
    assert gen["client"].calls == 1 and gen["sleeps"] == []


@pytest.mark.parametrize("deadline_seconds", [None, 20])
def test_model_timeout_exception_is_treated_as_timeout(rag_app, gen, deadline_seconds):
    gen["client"] = _Client([_client_error("ModelTimeoutException", 408), None])
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.invoke_generation_within_deadline(_deadline(deadline_seconds), "m", "s", [])
    assert gen["client"].calls == 1


def test_read_timeout_follows_the_remaining_time(rag_app, gen):
    gen["client"] = _Client([None])
    rag_app.invoke_generation_within_deadline(time.monotonic() + 12.9, rag_app.BEDROCK_MODEL_ID, "s",
                                              [{"role": "user", "content": "q"}])
    # 残り 12.9 秒から接続の期限 2 秒と余裕 0.5 秒を引き、整数秒に切り捨てた 10 秒
    assert gen["timeouts"] == [10]
    gen["client"] = _Client([None])
    rag_app.invoke_generation_within_deadline(None, rag_app.BEDROCK_MODEL_ID, "s",
                                              [{"role": "user", "content": "q"}])
    assert gen["timeouts"][-1] == rag_app.SYNC_GENERATION_READ_TIMEOUT_SECONDS


def test_no_time_left_does_not_call_the_model(rag_app, gen, capsys):
    gen["client"] = _Client([None])
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.invoke_generation_within_deadline(time.monotonic() + 0.5, "m", "s", [], request_id="req-1")
    assert gen["client"].calls == 0
    line = _json_lines(capsys.readouterr().out)[-1]
    assert line["event"] == "generation_timeout" and line["cause"] == "no_time_left"
    assert line["requestId"] == "req-1" and line["readTimeoutSeconds"] is None


# ------------------------------------------------------------------ 再試行は残り時間の中だけ
@pytest.mark.parametrize("error", [
    _client_error("ThrottlingException", 429),
    _client_error("ServiceUnavailableException", 503),
    _client_error("InternalServerException", 500),
    EndpointConnectionError(endpoint_url="https://bedrock-runtime"),
])
def test_retryable_failure_is_retried_when_time_remains(rag_app, gen, capsys, error):
    gen["client"] = _Client([error, None])
    text, _usage, _stop = rag_app.invoke_generation_within_deadline(
        time.monotonic() + 25, rag_app.BEDROCK_MODEL_ID, "s", [{"role": "user", "content": "q"}],
        request_id="req-2")
    assert text == "本文" and gen["client"].calls == 2 and len(gen["sleeps"]) == 1
    retry_line = next(l for l in _json_lines(capsys.readouterr().out) if l["event"] == "generation_retry")
    assert retry_line["requestId"] == "req-2"
    # 成功したやり直しで P1-rag-error-lines（Error / Exception を含む行）を鳴らさない
    raw = json.dumps(retry_line)
    assert all(word not in raw for word in ("Error", "error", "Exception", "exception", "Throttling"))


def test_throttling_uses_the_longer_backoff(rag_app, gen):
    gen["client"] = _Client([_client_error("ThrottlingException", 429), None])
    rag_app.invoke_generation_within_deadline(time.monotonic() + 25, rag_app.BEDROCK_MODEL_ID, "s",
                                              [{"role": "user", "content": "q"}])
    assert gen["sleeps"] == [0.5 * rag_app.GENERATION_RETRY_THROTTLE_BASE_SECONDS]


def test_retry_is_skipped_when_it_would_not_fit(rag_app, gen, capsys):
    gen["client"] = _Client([_client_error("ThrottlingException", 429), None])
    remaining = rag_app.GENERATION_RETRY_MIN_REMAINING_SECONDS - 1
    with pytest.raises(ClientError):
        rag_app.invoke_generation_within_deadline(time.monotonic() + remaining, "m", "s", [],
                                                  request_id="req-3")
    assert gen["client"].calls == 1 and gen["sleeps"] == []
    line = _json_lines(capsys.readouterr().out)[-1]
    assert line["event"] == "generation_retry_skipped" and line["reason"] == "throttle"
    assert line["requestId"] == "req-3"


def test_log_lines_omit_request_id_when_the_caller_has_none(rag_app, gen, capsys):
    gen["client"] = _Client([_read_timeout()])
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.invoke_generation_within_deadline(time.monotonic() + 20, "m", "s", [])
    line = _json_lines(capsys.readouterr().out)[-1]
    assert "requestId" not in line and line["readTimeoutSeconds"] == 17


def test_without_deadline_retryable_failures_are_retried_up_to_the_attempt_limit(rag_app, gen, capsys):
    """期限なし（既定）: 従来の SDK の再試行から時間切れだけを外した形。残り時間では止めず、回数で止める。"""
    assert rag_app.SYNC_GENERATION_MAX_ATTEMPTS == 5  # Config の max_attempts 4 + 最初の 1 回（従来と同じ）
    gen["client"] = _Client([_client_error("ThrottlingException", 429)] * 4 + [None])
    text, _usage, _stop = rag_app.invoke_generation_within_deadline(
        None, rag_app.BEDROCK_MODEL_ID, "s", [{"role": "user", "content": "q"}])
    assert text == "本文" and gen["client"].calls == 5 and len(gen["sleeps"]) == 4
    assert gen["timeouts"] == [25] * 5
    lines = _json_lines(capsys.readouterr().out)
    assert [l["event"] for l in lines] == ["generation_retry"] * 4

    gen["client"] = _Client([_client_error("ThrottlingException", 429)] * 6)
    with pytest.raises(ClientError):
        rag_app.invoke_generation_within_deadline(None, "m", "s", [])
    assert gen["client"].calls == 5


def test_retries_stop_at_the_attempt_limit(rag_app, monkeypatch, gen):
    monkeypatch.setattr(rag_app, "SYNC_GENERATION_MAX_ATTEMPTS", 3)
    gen["client"] = _Client([_client_error("ThrottlingException", 429)] * 5)
    with pytest.raises(ClientError):
        rag_app.invoke_generation_within_deadline(time.monotonic() + 600, "m", "s", [])
    assert gen["client"].calls == 3


def test_non_retryable_error_is_raised_at_once(rag_app, gen):
    gen["client"] = _Client([_client_error("ValidationException", 400), None])
    with pytest.raises(ClientError):
        rag_app.invoke_generation_within_deadline(time.monotonic() + 25, "m", "s", [])
    assert gen["client"].calls == 1


# ------------------------------------------------------------------ クライアントの分離
def test_sync_generation_client_has_no_sdk_retries_and_other_clients_are_unchanged(rag_app):
    rag_app._sync_generation_client.cache_clear()
    client = rag_app._sync_generation_client(7)
    assert client.meta.config.read_timeout == 7
    assert client.meta.config.retries["total_max_attempts"] == 1
    assert rag_app._sync_generation_client(7) is client
    # 共有のクライアント（ストリーミング・じっくりが後で使う）と見出しのクライアントは変えない
    assert rag_app.bedrock_runtime.meta.config.retries["mode"] == "adaptive"
    assert rag_app.bedrock_runtime.meta.config.read_timeout == 25
    assert rag_app.bedrock_runtime_title.meta.config.retries["total_max_attempts"] == 1


# ------------------------------------------------------------------ ハンドラ（利用者へ返る形と監視）
def _event(body):
    return {
        "httpMethod": "POST",
        "requestContext": {"requestId": "req-timeout",
                           "authorizer": {"claims": {"sub": "user-secret-sub"}}},
        "body": json.dumps(body, ensure_ascii=False),
    }


def _common_pipeline(rag_app, monkeypatch, saved):
    monkeypatch.setattr(rag_app, "ENVIRONMENT", "dev")
    monkeypatch.setattr(rag_app, "get_chat_history", lambda *a, **k: [])
    monkeypatch.setattr(rag_app.telemetry, "stamp_reformulation", lambda *a, **k: None)
    monkeypatch.setattr(rag_app, "enqueue_session_title", lambda *a: None)
    monkeypatch.setattr(rag_app, "save_message_to_dynamodb", lambda **k: saved.append(k) or "m")


def _assert_timeout_response(rag_app, response, output, gen):
    assert gen["client"].calls == 1
    assert response["statusCode"] == 503
    assert json.loads(response["body"]) == {
        "error": "GenerationTimeout",
        "message": rag_app.GENERATION_TIMEOUT_RESPONSE["message"],
        "requestId": "req-timeout",
    }
    lines = _json_lines(output)
    err = next(l for l in lines if l["event"] == "rag_error")
    assert err["statusCode"] == 503 and err["stage"] == "generate"
    timeout_line = next(l for l in lines if l["event"] == "generation_timeout")
    assert timeout_line["requestId"] == err["requestId"] == "req-timeout"
    assert err["errorCode"] == "GenerationTimeoutError"
    req = next(l for l in lines if l["event"] == "rag_request")
    assert req["statusCode"] == 503
    assert QUESTION not in output and "user-secret-sub" not in output


def test_handler_normal_returns_timeout_response_without_saving(rag_app, monkeypatch, gen, capsys):
    saved = []
    _common_pipeline(rag_app, monkeypatch, saved)
    monkeypatch.setattr(rag_app, "needs_clarify", lambda *a: (False, []))
    monkeypatch.setattr(rag_app, "maybe_rewrite_search_query",
                        lambda q, *a, **k: (q, {"enabled": False, "status": "skipped"}) if k.get("return_trace") else q)
    monkeypatch.setattr(rag_app, "retrieve_for_normal_query", lambda *a, **k: {"retrievalResults": [{
        "score": 0.9, "content": {"text": "KBの合成根拠"},
        "metadata": {"x-amz-bedrock-kb-source-uri": "s3://kb/doc.pdf"},
    }]})
    gen["client"] = _Client([_read_timeout(), None])
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    _assert_timeout_response(rag_app, response, capsys.readouterr().out, gen)
    assert saved == []


def test_handler_law_returns_timeout_response_without_saving(rag_app, monkeypatch, gen, capsys):
    saved = []
    _common_pipeline(rag_app, monkeypatch, saved)
    monkeypatch.setattr(rag_app, "LAW_RAG_ENABLED", "true")
    monkeypatch.setattr(rag_app, "LAW_KNOWLEDGE_BASE_ID", "ABCDEFGHIJ")
    monkeypatch.setattr(rag_app, "query_law_knowledge_base", lambda query: {"retrievalResults": [{
        "score": 0.92,
        "metadata": {
            "x-amz-bedrock-kb-source-uri": "s3://law-bucket/kb/egov/123/2025/main/00001.txt",
            "source_type": "law", "source_url": "https://laws.e-gov.go.jp/law/123",
            "document_granularity": "provision_unit", "law_id": "123", "law_title": "建築基準法",
            "law_number": "昭和二十五年法律第二百一号", "effective_date": "2025-06-01",
            "provision_type": "main", "provision_reference": "第1条",
        },
        "content": {"text": "法令本文"},
    }]})
    gen["client"] = _Client([_read_timeout(), None])
    response = rag_app.lambda_handler(_event({"mode": "law", "query": QUESTION}), None)
    _assert_timeout_response(rag_app, response, capsys.readouterr().out, gen)
    assert saved == []


def _normal_pipeline(rag_app, monkeypatch, saved, retrieve=None):
    _common_pipeline(rag_app, monkeypatch, saved)
    # 署名付き URL の作成は認証情報を探して数秒かかることがあり、時計の計算を乱すので素通しにする
    monkeypatch.setattr(rag_app, "presign_source_uri", lambda _client, uri: uri)
    monkeypatch.setattr(rag_app, "needs_clarify", lambda *a: (False, []))
    monkeypatch.setattr(rag_app, "maybe_rewrite_search_query",
                        lambda q, *a, **k: (q, {"enabled": False, "status": "skipped"}) if k.get("return_trace") else q)

    def retrieve_results(*_a, **_k):
        if retrieve:
            retrieve()
        return {"retrievalResults": [{
            "score": 0.9, "content": {"text": "KBの合成根拠"},
            "metadata": {"x-amz-bedrock-kb-source-uri": "s3://kb/doc.pdf"},
        }]}

    monkeypatch.setattr(rag_app, "retrieve_for_normal_query", retrieve_results)


class _ShiftedTime:
    """app.py の時計だけを進める（time.monotonic / perf_counter / time）。ほかは本物の time に任せる。"""

    def __init__(self):
        self.offset = 0.0

    def advance(self, seconds):
        self.offset += seconds

    def monotonic(self):
        return time.monotonic() + self.offset

    def perf_counter(self):
        return time.perf_counter() + self.offset

    def time(self):
        return time.time() + self.offset

    def __getattr__(self, name):
        return getattr(time, name)


def test_default_has_no_deadline_and_success_after_26_seconds_is_still_success(rag_app, monkeypatch, gen):
    """既定（期限なし）: 生成の前に受付から 27 秒使っても、読み取りの期限は 25 秒のまま、モデルを呼び、
    返った生成は成功として保存・応答する（29 秒を過ぎた分は API Gateway が 504 を返し、
    画面が保存された回答を読み直す。PR #255）。"""
    assert rag_app.GENERATION_DEADLINE_SECONDS is None
    saved = []
    clock = _ShiftedTime()
    monkeypatch.setattr(rag_app, "time", clock)
    # 応答予算（26 秒）も、期限つきの上限（28.5 秒）から接続と余裕を引いた所も超える
    _normal_pipeline(rag_app, monkeypatch, saved, retrieve=lambda: clock.advance(27))
    gen["client"] = _Client([None])
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    assert response["statusCode"] == 200
    assert json.loads(response["body"])["content"].endswith("本文")
    assert gen["client"].calls == 1 and gen["timeouts"] == [25]
    assert "本文" in json.dumps(saved, ensure_ascii=False, default=str)


def test_default_read_timeout_after_slow_retrieval_is_a_single_call(rag_app, monkeypatch, gen, capsys):
    """既定（期限なし）: 残り時間が無くても打ち切らずに呼び、時間切れなら 1 回だけで 503（保存しない）。"""
    saved = []
    clock = _ShiftedTime()
    monkeypatch.setattr(rag_app, "time", clock)
    _normal_pipeline(rag_app, monkeypatch, saved, retrieve=lambda: clock.advance(27))
    gen["client"] = _Client([_read_timeout(), None])
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    _assert_timeout_response(rag_app, response, capsys.readouterr().out, gen)
    assert gen["timeouts"] == [25] and saved == []


def test_explicit_deadline_keeps_the_bounded_behavior_in_the_handler(rag_app, monkeypatch, gen, capsys):
    """期限を明示した時: 生成の前に期限を使い切れば、モデルを呼ばずに 503（従来の期限つきの動き）。"""
    saved = []
    clock = _ShiftedTime()
    monkeypatch.setattr(rag_app, "time", clock)
    monkeypatch.setattr(rag_app, "GENERATION_DEADLINE_SECONDS", 26.0)
    _normal_pipeline(rag_app, monkeypatch, saved, retrieve=lambda: clock.advance(27))
    gen["client"] = _Client([None])
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    output = capsys.readouterr().out
    assert response["statusCode"] == 503 and gen["client"].calls == 0 and saved == []
    line = next(l for l in _json_lines(output) if l["event"] == "generation_timeout")
    assert line["cause"] == "no_time_left" and line["deadlineSet"] is True

    # 残りがある時は、読み取りの期限が残りに合わせて短くなる（26 - 10 - 接続 2 - 余裕 0.5 → 最大 13 秒。
    # テストの実行そのものにかかる時間の分だけ、さらに短くなりうる）
    clock2 = _ShiftedTime()
    monkeypatch.setattr(rag_app, "time", clock2)
    _normal_pipeline(rag_app, monkeypatch, saved, retrieve=lambda: clock2.advance(10))
    gen["client"] = _Client([None])
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    assert response["statusCode"] == 200 and len(gen["timeouts"]) == 1 and 1 <= gen["timeouts"][0] <= 13


def test_handler_passes_the_generation_deadline_to_generation(rag_app, monkeypatch, gen):
    seen = {}
    saved = []
    _common_pipeline(rag_app, monkeypatch, saved)
    monkeypatch.setattr(rag_app, "needs_clarify", lambda *a: (False, []))
    monkeypatch.setattr(rag_app, "maybe_rewrite_search_query",
                        lambda q, *a, **k: (q, {"enabled": False, "status": "skipped"}) if k.get("return_trace") else q)
    monkeypatch.setattr(rag_app, "retrieve_for_normal_query", lambda *a, **k: {"retrievalResults": [{
        "score": 0.9, "content": {"text": "KBの合成根拠"},
        "metadata": {"x-amz-bedrock-kb-source-uri": "s3://kb/doc.pdf"},
    }]})

    def generate(*_args, **kwargs):
        seen["deadline"] = kwargs.get("generation_deadline")
        # PR #270 は request_deadline を引用の経路の判定に使う。名前を分け、引数が重ならないようにしている
        assert "request_deadline" not in kwargs
        return "回答"

    monkeypatch.setattr(rag_app, "generate_response_with_claude", generate)
    # 既定は期限なし
    response = rag_app.lambda_handler(_event({"query": QUESTION}), None)
    assert response["statusCode"] == 200
    assert seen["deadline"] is None

    # 期限を明示した時は、受付からその秒数の時刻を渡す
    monkeypatch.setattr(rag_app, "GENERATION_DEADLINE_SECONDS", rag_app.RESPONSE_TIME_BUDGET_SECONDS)
    before = time.monotonic()
    rag_app.lambda_handler(_event({"query": QUESTION}), None)
    assert before < seen["deadline"] <= time.monotonic() + rag_app.RESPONSE_TIME_BUDGET_SECONDS

    monkeypatch.setattr(rag_app, "GENERATION_DEADLINE_SECONDS", rag_app.RESPONSE_TIME_BUDGET_SECONDS + 2)
    before = time.monotonic()
    rag_app.lambda_handler(_event({"query": QUESTION}), None)
    assert before + rag_app.RESPONSE_TIME_BUDGET_SECONDS + 2 <= seen["deadline"]
    assert seen["deadline"] <= time.monotonic() + rag_app.RESPONSE_TIME_BUDGET_SECONDS + 2


@pytest.mark.parametrize("label, value", [
    ("unset", None), ("empty", ""), ("blank", " "), ("zero", "0"), ("zero_float", "0.0"),
])
def test_generation_deadline_defaults_to_none(load_rag_module, monkeypatch, label, value):
    """未設定・空・0 は期限なし。応答予算（RESPONSE_TIME_BUDGET_SECONDS）からは引き継がない。"""
    from unittest.mock import patch
    if value is None:
        monkeypatch.delenv("GENERATION_DEADLINE_SECONDS", raising=False)
    else:
        monkeypatch.setenv("GENERATION_DEADLINE_SECONDS", value)
    monkeypatch.setenv("RESPONSE_TIME_BUDGET_SECONDS", "24")
    with patch("boto3.client"), patch("boto3.resource"):
        mod = load_rag_module(f"rag_app_generation_deadline_default_{label}", "app.py")
    assert mod.GENERATION_DEADLINE_SECONDS is None


@pytest.mark.parametrize("value, accepted", [
    ("3.49", False), ("3.5", True),      # 下限 = 接続 2 + 余裕 0.5 + 読み取り 1
    ("28.5", True), ("28.51", False),    # 上限 = 29 - 503 を返す余裕 0.5
    ("29", False), ("0.5", False), ("1", False), ("-1", False), ("26", True),
    ("abc", False), ("nan", False),
])
def test_generation_deadline_bounds(load_rag_module, monkeypatch, value, accepted):
    import sys
    from unittest.mock import patch
    monkeypatch.setenv("GENERATION_DEADLINE_SECONDS", value)
    name = f"rag_app_generation_deadline_{value.replace('.', '_').replace('-', 'm')}"
    try:
        with patch("boto3.client"), patch("boto3.resource"):
            if accepted:
                assert load_rag_module(name, "app.py").GENERATION_DEADLINE_SECONDS == float(value)
            else:
                with pytest.raises(ValueError):
                    load_rag_module(name, "app.py")
    finally:
        if not accepted:
            sys.modules.pop(name, None)


class _FakeClock:
    def __init__(self, now):
        self.now = now

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


@pytest.mark.parametrize("remaining", [3.5, 3.51, 4.49, 7.99, 10.0, 22.5, 24.4, 28.5])
def test_call_returns_by_the_deadline_even_when_connect_takes_its_full_limit(rag_app, monkeypatch, remaining):
    """接続に上限いっぱい・読み取りも期限いっぱいかかっても、呼び出しは deadline までに戻る。"""
    clock = _FakeClock(1000.0)
    monkeypatch.setattr(rag_app, "time", clock)
    seen = []

    def factory(read_timeout):
        seen.append(read_timeout)

        class Client:
            def converse(self, **_kwargs):
                clock.now += rag_app.SYNC_GENERATION_CONNECT_TIMEOUT_SECONDS + read_timeout
                raise _read_timeout()

            invoke_model = converse

        return Client()

    monkeypatch.setattr(rag_app, "_sync_generation_client", factory)
    deadline = clock.now + remaining
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.invoke_generation_within_deadline(deadline, rag_app.BEDROCK_MODEL_ID, "s",
                                                  [{"role": "user", "content": "q"}])
    assert len(seen) == 1 and seen[0] >= 1
    assert clock.now <= deadline - rag_app.GENERATION_RETURN_MARGIN_SECONDS


def test_reported_case_returns_before_29_seconds(rag_app, monkeypatch):
    """Codex の再現条件（生成の前の処理 4.1 秒・接続 1.9 秒・応答なし）を、設定できる最大の期限で。"""
    clock = _FakeClock(0.0)
    monkeypatch.setattr(rag_app, "time", clock)

    def factory(read_timeout):
        class Client:
            def converse(self, **_kwargs):
                clock.now += 1.9 + read_timeout
                raise _read_timeout()

            invoke_model = converse

        return Client()

    monkeypatch.setattr(rag_app, "_sync_generation_client", factory)
    deadline = rag_app.GENERATION_DEADLINE_MAX_SECONDS
    clock.now = 4.1
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.invoke_generation_within_deadline(deadline, rag_app.BEDROCK_MODEL_ID, "s",
                                                  [{"role": "user", "content": "q"}])
    assert clock.now <= 29 - rag_app.GENERATION_RETURN_MARGIN_SECONDS


# ------------------------------------------------------------------ ストリーミング（PR #250）と合わせた時
def test_streaming_call_is_never_retried_and_uses_the_shared_client(rag_app, gen):
    """本文を流す呼び出し（on_text あり）は、途中まで流した本文を流し直さないよう 1 回だけ呼ぶ。"""
    from botocore.exceptions import ConnectionClosedError
    calls = []

    def streaming_invoke(client, model_id, system_prompt, messages, call_name=None, on_text=None):
        calls.append(client)
        on_text("途中まで")
        raise ConnectionClosedError(endpoint_url="https://bedrock-runtime")

    streamed = []
    with pytest.raises(ConnectionClosedError):
        rag_app.invoke_generation_within_deadline(
            time.monotonic() + 25, "m", "s", [], invoke=streaming_invoke, on_text=streamed.append)
    assert calls == [rag_app.bedrock_runtime] and streamed == ["途中まで"]
    assert gen["timeouts"] == [] and gen["sleeps"] == []

    def read_timeout_invoke(client, model_id, system_prompt, messages, call_name=None, on_text=None):
        calls.append(client)
        raise _read_timeout()

    with pytest.raises(ReadTimeoutError):
        rag_app.invoke_generation_within_deadline(
            time.monotonic() + 25, "m", "s", [], invoke=read_timeout_invoke, on_text=streamed.append)
    assert len(calls) == 2


def test_frontend_shows_the_same_timeout_message(rag_app):
    """先輩チャットの画面（knowledge-research.mjs）はサーバーの本文を出さず、同じ文面の定数を出す。"""
    from pathlib import Path
    source = (Path(__file__).resolve().parents[2] / "frontend" / "src" / "lib" / "knowledge-research.mjs").read_text(encoding="utf-8")
    assert f"GENERATION_TIMEOUT_MESSAGE = '{rag_app.GENERATION_TIMEOUT_RESPONSE['message']}'" in source
