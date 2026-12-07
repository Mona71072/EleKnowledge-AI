"""段階 2' の残り（docs/api/rag-research.md B1〜B5・T1〜T5・C1〜C11・S1〜S7・E1〜E8）の受け入れ条件。"""

import importlib.util
import io
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"
sys.path.insert(0, str(RAG_DIR))


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, RAG_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


worker = _load("research_worker_engine_test", "research_worker.py")
api = _load("research_api_engine_test", "research_api.py")
import research_aspects as aspects  # noqa: E402
import research_evidence_cleanup as cleanup  # noqa: E402
import research_evidence_store as store  # noqa: E402
import research_request  # noqa: E402
import research_rerank as rerank  # noqa: E402
import research_trace  # noqa: E402

TEXT = "据付時のかご枠の寸法は図面のとおりに確認する"
LAW_TEXT = "昇降機の設置には建築確認の申請が必要である"
CARD_TEXT = "現場ではかご枠の寸法を二人で確認すると手戻りが少ない"
NOW = datetime(2026, 11, 13, 12, 0, tzinfo=timezone.utc)


def _doc(uri, text=TEXT, model_type="AXIEZ", score=0.8, page=3.0, category="spec"):
    return {"score": score, "content": {"text": text},
            "metadata": {"uri": uri, "model_type": model_type, "category": category,
                         "x-amz-bedrock-kb-document-page-number": page}}


def _plan(aspects_value=None, **extra):
    return json.dumps({"kind": "single", "risk": "low", "domain": "other", "models": [],
                       "searches": [{"query": "検索1", "purpose": "a"}, {"query": "検索2", "purpose": "b"}],
                       "aspects": aspects_value or [], **extra}, ensure_ascii=False)


def _judge(*entries, retry=None):
    return json.dumps({"coverage": [
        {"aspect": aspect, "status": status, "evidenceId": eid, "quoteIndex": 0 if eid else None}
        for aspect, status, eid in entries
    ], "retry": retry}, ensure_ascii=False)


def _claims(*claims, unknown=()):
    return json.dumps({"claims": list(claims), "unknownPoints": list(unknown)}, ensure_ascii=False)


def _claim(text, refs=("E1",), quote=TEXT, aspect="A1", section="conclusion", model=None):
    return {"text": text, "evidenceIds": list(refs), "modelType": model, "section": section,
            "aspectId": aspect, "quote": quote}


def _app(outputs, results=None, *, judges=None, search_calls=None, law=None, cards=None, **attrs):
    """モデルの応答を call_name ごとに順に返す偽の app。"""
    # 応答は呼び出しの種類ごとに順に返し、使い切ったら最後の応答を返し続ける（判定のやり直し F17 のため）
    queues = {name: list(values) for name, values in outputs.items()}
    calls = []

    def invoke_generation(*args, **kwargs):
        calls.append((kwargs["call_name"], args[3][0]["content"]))
        queue = queues[kwargs["call_name"]]
        return (queue.pop(0) if len(queue) > 1 else queue[0]), {"inputTokens": 10, "outputTokens": 5}, "end_turn"

    def query_knowledge_base(query, **kwargs):
        if search_calls is not None:
            search_calls.append(query)
        return {"retrievalResults": [dict(item) for item in (results or [])],
                "_traceSearch": {"returned": len(results or []), "afterPostFilter": len(results or []),
                                 "latencyMs": 5}}

    def extract_citations(items):
        names = [item["metadata"]["uri"].rsplit("/", 1)[-1] for item in items]
        return names, [{"documentName": name, "sourceUri": item["metadata"]["uri"]}
                       for name, item in zip(names, items)]

    app = SimpleNamespace(
        BEDROCK_MODEL_ID="model", bedrock_runtime=object(), invoke_generation=invoke_generation,
        expand_query_abbreviations=lambda value: value, query_knowledge_base=query_knowledge_base,
        merge_retrieval_results=lambda *groups: [item for group in groups for item in group],
        chunk_text=lambda item: item["content"]["text"],
        KB_PROFILE=SimpleNamespace(source_uri_key="uri"), HANDLED_MODEL_TYPES=frozenset(),
        extract_citations_from_selected=extract_citations,
        model_type_matches=lambda metadata, model: metadata.get("model_type") == model,
        calls=calls, **attrs,
    )
    if law is not None:
        law_rows = [{"score": 0.7, "content": {"text": text}, "metadata": {"law": name}} for name, text in law]
        app.ENVIRONMENT, app.LAW_RAG_ENABLED, app.LAW_KNOWLEDGE_BASE_ID = "dev", "true", "LAWKB00001"
        app.law_rag_is_enabled = lambda *args: True
        app.normalize_query_text = lambda value: value
        app.query_law_knowledge_base = Mock(return_value={"retrievalResults": law_rows})
        app.select_retrieval_results = lambda rows, mode: rows
        app.prepare_law_references = lambda rows, request_deadline=None: rows
        app.extract_law_citations = lambda rows: (
            [row["metadata"]["law"] for row in rows],
            [{"documentName": row["metadata"]["law"], "sourceUri": f"https://laws.e-gov.go.jp/{index}",
              "lawCitation": {"lawTitle": "建築基準法", "provisionReference": row["metadata"]["law"],
                              "sourceUrl": f"https://laws.e-gov.go.jp/{index}", "effectiveDate": "2025-04-01"}}
             for index, row in enumerate(rows)])
    if cards is not None:
        app.KNOWHOW_ENABLED, app.KNOWHOW_INDEX_BUCKET, app.KNOWHOW_INDEX_KEY = True, "bucket", "index.json"
        app.load_index = lambda **kwargs: {"cards": cards}
        app.search_index = Mock(return_value={"matches": cards})
        app.confirm_published = lambda matches: matches
    return app


def _run(app, question="AXIEZの据付寸法は？", filters=None, **kwargs):
    trace = research_trace.new_state()
    result = worker.run_research(app, question, filters or {}, progress=lambda *a, **k: None,
                                 deadline=worker.time.monotonic() + 170, trace=trace, **kwargs)
    return result, trace


# ---------------------------------------------------------------- 2'-b リランク

class _RerankClient:
    def __init__(self, scores=None, error=None):
        self.calls, self.scores, self.error = [], scores or {}, error

    def rerank(self, **kwargs):
        self.calls.append(kwargs)
        if self.error:
            raise self.error
        return {"results": [{"index": index, "relevanceScore": self.scores.get(source["inlineDocumentSource"]
                                                                              ["textDocument"]["text"], 0.1)}
                            for index, source in enumerate(kwargs["sources"])]}


def test_b1_rerank_is_not_called_without_model_arn():
    client = _RerankClient()
    rows, trace = rerank.rerank([_doc("s3://b/a.pdf")], "q", chunk_text=lambda r: r["content"]["text"],
                                deadline=None, arn="", client=client)
    assert client.calls == [] and trace["status"] == "skipped" and trace["reason"] == "disabled"
    assert "rerankScore" not in rows[0]


def test_b2_at_most_100_candidates_in_one_call():
    client = _RerankClient()
    results = [_doc(f"s3://b/{index}.pdf", text=f"本文{index}", score=index / 200) for index in range(101)]
    _, trace = rerank.rerank(results, "q", chunk_text=lambda r: r["content"]["text"], deadline=None,
                             arn="arn:rerank", client=client)
    assert len(client.calls) == 1 and len(client.calls[0]["sources"]) == 100
    assert trace["status"] == "applied" and trace["candidates"] == 100


def test_b3_selection_follows_rerank_but_keeps_the_kb_score_threshold():
    client = _RerankClient(scores={"本文A": 0.1, "本文B": 0.9, "本文C": 0.99})
    results = [_doc("s3://b/a.pdf", "本文A", score=0.9), _doc("s3://b/b.pdf", "本文B", score=0.5),
               _doc("s3://b/c.pdf", "本文C", score=0.29)]
    ranked, _ = rerank.rerank(results, "q", chunk_text=lambda r: r["content"]["text"], deadline=None,
                              arn="arn:rerank", client=client)
    selected = worker.select_research_evidence(ranked, lambda r: r["content"]["text"], "uri")
    assert [item["uri"] for item in selected] == ["s3://b/b.pdf", "s3://b/a.pdf"]
    assert selected[0]["rerankScore"] == 0.9


def test_b4_failure_and_short_deadline_fall_back_to_kb_order():
    client = _RerankClient(error=RuntimeError("boom"))
    rows, trace = rerank.rerank([_doc("s3://b/a.pdf")], "q", chunk_text=lambda r: r["content"]["text"],
                                deadline=None, arn="arn:rerank", client=client)
    assert trace["status"] == "fallback" and "rerankScore" not in rows[0]
    client = _RerankClient()
    _, trace = rerank.rerank([_doc("s3://b/a.pdf")], "q", chunk_text=lambda r: r["content"]["text"],
                             deadline=worker.time.monotonic() + 30, arn="arn:rerank", client=client)
    assert client.calls == [] and trace["reason"] == "deadline"


@pytest.fixture(autouse=True)
def _fake_model_clients(monkeypatch):
    """本物の Bedrock クライアントを作らない（読み取りの上限だけを持つ偽物）。"""
    monkeypatch.setattr(worker, "_model_clients", {})
    monkeypatch.setattr(worker, "_new_model_client", lambda region, timeout: SimpleNamespace(read_timeout=timeout))


def test_model_calls_use_a_read_timeout_within_the_job_budget():
    app = SimpleNamespace(AWS_REGION="ap-northeast-1", bedrock_runtime="default")
    assert worker._model_client(app, None) == "default"
    assert worker._model_client(app, worker.time.monotonic() + 170).read_timeout == worker.MODEL_READ_TIMEOUT_SECONDS
    assert worker._model_client(app, worker.time.monotonic() + 40).read_timeout <= 35
    with pytest.raises(TimeoutError):
        worker._model_client(app, worker.time.monotonic() + 3)


# ---------------------------------------------------------------- 2'-c 検索対象（C1）

def test_c1_sources_default_and_validation():
    base = {"query": "q", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"}
    assert research_request.normalize_research_request(base)["sources"] == ["document"]
    assert research_request.normalize_research_request(
        {**base, "sources": ["law", "document", "law"]})["sources"] == ["document", "law"]
    for bad in ([], ["web"], "law", [1]):
        with pytest.raises(ValueError):
            research_request.normalize_research_request({**base, "sources": bad})


def _event(groups=""):
    return {"requestContext": {"authorizer": {"claims": {"sub": "u1", "cognito:groups": groups}}}}


def test_c1_available_sources_follow_stack_settings_and_admin_group(monkeypatch):
    monkeypatch.setenv("RESEARCH_SOURCES", "document,law,knowhow")
    monkeypatch.setenv("ADMIN_GROUP_NAME", "admin")
    assert api.available_sources(_event("")) == ["document", "law"]
    assert api.available_sources(_event("[admin, users]")) == ["document", "law", "knowhow"]
    monkeypatch.setenv("RESEARCH_SOURCES", "document")
    assert api.available_sources(_event("admin")) == ["document"]


def test_c1_post_rejects_a_source_the_user_cannot_use(monkeypatch):
    monkeypatch.setenv("RESEARCH_SOURCES", "document")
    body = {"query": "q", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000", "sources": ["law"]}
    event = {**_event(), "httpMethod": "POST", "path": "/dev/rag/research", "body": json.dumps(body)}
    with patch.object(api, "_load_rag_app", return_value=SimpleNamespace()):
        result = api._handle_post(event, {}, "u1", Mock(), Mock())
    assert result["statusCode"] == 400


# ---------------------------------------------------------------- 2'-c 論点と原文引用（C2・C5・C8・C9）

def test_c2_aspects_fall_back_to_the_whole_question():
    assert aspects.normalize_aspects("broken", "建築基準法の届出は必要？", law_selected=True)[0]["kind"] == "legal"
    assert aspects.normalize_aspects([], "建築基準法の届出は必要？", law_selected=False)[0]["kind"] == "technical"


def _ev(eid, kind, text):
    return {"id": eid, "sourceKind": kind, "text": text, "uri": f"u/{eid}", "metadata": {}}


def test_c5_aspect_judgement_is_checked_by_code():
    evidence = [_ev("E1", "document", TEXT), _ev("E2", "law", LAW_TEXT), _ev("E3", "knowhow", CARD_TEXT)]
    asp = [{"id": "A1", "kind": "legal", "question": "届出"}, {"id": "A2", "kind": "legal", "question": "届出2"},
           {"id": "A3", "kind": "technical", "question": "寸法"}, {"id": "A4", "kind": "technical", "question": "x"}]
    judged = aspects.parse_judge(json.dumps({"coverage": [
        {"aspect": "A1", "status": "direct", "evidenceId": "E1", "quoteIndex": 0},   # 法令の論点を技術資料で
        {"aspect": "A2", "status": "direct", "evidenceId": "E2", "quoteIndex": 0},
        {"aspect": "A3", "status": "direct", "evidenceId": "E3", "quoteIndex": 0},   # ノウハウは reference
        {"aspect": "A4", "status": "direct", "evidenceId": "E1", "quoteIndex": 5},   # 範囲外
    ]}))
    statuses = [row["status"] for row in aspects.assess(asp, judged, evidence)]
    assert statuses == ["missing", "supported", "reference", "missing"]


def test_c8_c9_quotes_must_be_verbatim_and_legal_claims_need_law():
    evidence = [_ev("E1", "document", TEXT), _ev("E2", "law", LAW_TEXT)]
    asp = [{"id": "A1", "kind": "technical", "question": "t"}, {"id": "A2", "kind": "legal", "question": "l"}]
    long_text = "あ" * 300
    evidence.append(_ev("E3", "document", long_text))
    claims = [
        {"claimId": "C1", "evidenceIds": ["E1"], "aspectId": "A1", "quote": "かご枠の寸法は 図面のとおりに確認"},
        {"claimId": "C2", "evidenceIds": ["E1"], "aspectId": "A1", "quote": "かご枠の大きさは図面で確かめる"},
        {"claimId": "C3", "evidenceIds": ["E1"], "aspectId": "A2", "quote": TEXT},
        {"claimId": "C4", "evidenceIds": ["E2"], "aspectId": "A2", "quote": LAW_TEXT},
        {"claimId": "C5", "evidenceIds": ["E3"], "aspectId": "A1", "quote": long_text[:250]},
    ]
    accepted, rejected = aspects.check_quotes_and_law(claims, evidence, asp)
    assert [c["claimId"] for c in accepted] == ["C1", "C3", "C4", "C5"]
    assert [(c["claimId"], reason) for c, reason in rejected] == [("C2", "rejected_quote")]
    assert accepted[1]["legalWithoutLaw"] is True and accepted[1]["aspectId"] is None  # F14
    assert len(accepted[3]["quote"]) == 180 and accepted[3]["quote"].endswith("…")


# ---------------------------------------------------------------- 2'-c 止める仕組み・調べ直し（C6・C7）

def test_c7_no_supported_aspect_stops_without_synthesis():
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")])
    result, trace = _run(app)
    assert [name for name, _ in app.calls] == ["research_plan", "research_judge", "research_judge"]
    research = result["research"]
    assert research["responseType"] == "not_found" and research["stopReason"] == "no_supported_aspect"
    assert "論点『AXIEZの据付寸法は？』は根拠で確認できませんでした。" in result["content"]
    assert "a.pdf p.3" in result["content"] and trace["stopReason"] == "no_supported_aspect"


def test_c7_partial_lists_missing_aspects():
    plan = _plan([{"kind": "technical", "question": "寸法"}, {"kind": "technical", "question": "重量"}])
    app = _app({"research_plan": [plan], "research_judge": [_judge(("A1", "direct", "E1"), ("A2", "missing", None))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")])
    result, _ = _run(app)
    assert result["research"]["responseType"] == "partial"
    assert "論点『重量』は根拠で確認できませんでした。" in result["content"]
    assert [a["status"] for a in result["research"]["aspects"]] == ["supported", "missing"]
    assert "<missing_aspects>\n[\"A2\"]\n</missing_aspects>" in app.calls[2][1]
    assert "> 『" + TEXT + "』" in result["content"]


def test_c6_one_retry_search_when_an_aspect_is_missing():
    searches = []
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge(("A1", "missing", None), retry={"query": "かご枠 寸法 図", "target": "document"}),
                                   _judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    base = app.query_knowledge_base

    def query_knowledge_base(query, **kwargs):
        response = base(query, **kwargs)
        if query == "かご枠 寸法 図":  # 調べ直しで新しい資料が見つかる
            response["retrievalResults"].append(_doc("s3://b/new.pdf", "かご枠の寸法の図の本文です"))
        return response

    app.query_knowledge_base = query_knowledge_base
    result, trace = _run(app)
    assert searches[3] == "かご枠 寸法 図"  # 調べ直し。その後に別の資料での確かめ（F24）が続くことがある
    assert [row["round"] for row in trace["judge"]] == ["initial", "retry1"]
    assert result["research"]["responseType"] == "answer"


def test_c6_no_retry_when_time_is_short():
    searches = []
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge(("A1", "missing", None), retry={"query": "別の語", "target": "document"})]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    worker.run_research(app, "q", {}, progress=lambda *a, **k: None, deadline=worker.time.monotonic() + 70)
    assert "別の語" not in searches


# ---------------------------------------------------------------- 2'-c 法令・ノウハウ（C3・C4・C9・C10）

def test_c3_document_only_does_not_search_law_or_knowhow():
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")], law=[("第1条", LAW_TEXT)], cards=[])
    _run(app, filters={"sources": ["document"]})
    app.query_law_knowledge_base.assert_not_called()
    app.search_index.assert_not_called()


def test_c9_c10_law_evidence_supports_a_legal_aspect():
    plan = _plan([{"kind": "technical", "question": "寸法"}, {"kind": "legal", "question": "届出"}],
                 lawQuery="昇降機 建築確認")
    app = _app({"research_plan": [plan],
                "research_judge": [_judge(("A1", "direct", "E1"), ("A2", "direct", "E2"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"),
                                               _claim("建築確認の申請が必要です", ("E2",), LAW_TEXT, "A2"),
                                               _claim("申請は不要です", ("E1",), TEXT, "A2"))],
                "research_check": [json.dumps({"supportedClaims": ["C1", "C2"]})]},
               [_doc("s3://b/a.pdf")], law=[("第6条", LAW_TEXT)])
    result, trace = _run(app, filters={"sources": ["document", "law"]})
    research = result["research"]
    assert [row["sourceKind"] for row in research["evidence"]] == ["document", "law"]
    assert research["flags"]["lawUnverified"] is False
    assert "建築基準法 第6条" in result["content"]
    assert any(doc.get("lawCitation") for doc in result["sourceDocuments"])
    assert "申請は不要です" not in result["content"]
    # F14: 技術資料だけを引く法令の論点の主張は捨てず、照合で裏付けが無ければ表示しない
    assert {row["claimId"]: row["outcome"] for row in trace["claims"]}["C3"] == "unsupported"
    assert app.query_law_knowledge_base.call_count == 3  # 初回 2 回＋法令の論点を別の条文で確かめる 1 回（F24）


def test_c9_knowhow_only_claim_is_marked_reference_and_other_product_is_excluded():
    cards = [{"knowledgeId": "K-1", "cardVersion": 2, "title": "二人で確認", "status": "published",
              "modelFit": "matched", "body": CARD_TEXT},
             {"knowledgeId": "K-2", "cardVersion": 1, "title": "他機種", "status": "published",
              "modelFit": "other_product", "body": CARD_TEXT + "他"}]
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "reference", "E1"))],
                "research_synthesis": [_claims(_claim("二人で確認すると手戻りが少ない", ("E1",), CARD_TEXT))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [], cards=cards)
    result, _ = _run(app, filters={"sources": ["knowhow"]})
    research = result["research"]
    assert [row["sourceKind"] for row in research["evidence"]] == ["knowhow"]
    assert research["claims"][0]["support"] == "reference_only" and research["flags"]["knowhowIncluded"]
    assert worker.KNOWHOW_ONLY_MARK in result["content"]
    assert "ノウハウ『二人で確認』（参考・正規文書ではない）" in result["content"]


# ---------------------------------------------------------------- 2'-T トレース

def test_t1_t3_trace_has_no_text_and_records_claim_outcomes():
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"),
                                               _claim("かご枠は青い", quote="かご枠は青いと書いてある"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf"), _doc("s3://b/w.pdf", "弱い候補の本文です", score=0.1)])
    result, state = _run(app)
    trace = research_trace.build(state, evidence=result["_evidence"])
    dumped = json.dumps(trace, ensure_ascii=False)
    assert trace["schemaVersion"] == 2 and trace["mode"] == "research"
    assert TEXT not in dumped and "かご枠は青い" not in dumped and "弱い候補の本文" not in dumped
    assert {row["claimId"]: row["outcome"] for row in trace["claims"]} == {"C1": "supported", "C2": "rejected_quote"}
    assert {row["outcome"] for row in trace["candidates"]} >= {"selected", "below_score"}
    assert trace["rerank"][0]["status"] == "skipped" and trace["searchAttemptCount"] == 4  # 初回 3 回＋確かめ 1 回（F24）
    assert [row["call"] for row in trace["generation"]] == [
        "research_plan", "research_judge", "research_synthesis", "research_check"]  # 確かめで新しい根拠が無ければ判定し直さない


def test_t4_job_status_message_does_not_return_the_trace():
    import inspect
    source = inspect.getsource(api._job_response)
    assert "retrievalTrace" not in source and '"research",' in source


def test_t5_large_trace_is_trimmed():
    state = research_trace.new_state()
    state["candidates"] = [{"documentName": "x" * 500} for _ in range(100)]
    trace = research_trace.build(state, evidence=[], base_item_bytes=390_000)
    assert trace["truncatedTrace"] is True


# ---------------------------------------------------------------- 2'-d 根拠の保存

def test_s1_store_is_off_by_default_and_needs_a_bucket(monkeypatch):
    monkeypatch.delenv(store.MODE_ENV, raising=False)
    assert store.config()[0] is False
    monkeypatch.setenv(store.MODE_ENV, "on")
    monkeypatch.delenv(store.BUCKET_ENV, raising=False)
    assert store.config()[0] is False
    monkeypatch.setenv(store.BUCKET_ENV, "bucket")
    monkeypatch.setenv(store.RETENTION_ENV, "90")
    assert store.config() == (True, "bucket", 30)


def test_s3_only_cited_evidence_is_saved_under_the_owner_key():
    s3 = Mock()
    evidence = [{"id": "E1", "uri": "s3://b/a.pdf", "text": TEXT, "metadata": {"model_type": "AXIEZ"},
                 "sourceKind": "document", "textHash": "h1"},
                {"id": "E2", "uri": "s3://b/b.pdf", "text": "使わない根拠", "metadata": {}, "textHash": "h2"}]
    expires = store.save(s3, "bucket", user_id="u1", session_id="s1", job_id="j1", evidence=evidence,
                         used_ids={"E1"}, filters={"modelType": "AXIEZ", "sources": ["document"]},
                         sources=["document"], now=NOW, days=7)
    kwargs = s3.put_object.call_args.kwargs
    body = json.loads(kwargs["Body"])
    assert kwargs["Key"] == "evidence/u1/s1/j1.json" and "ServerSideEncryption" not in kwargs
    assert [row["id"] for row in body["evidence"]] == ["E1"] and body["filters"] == {"modelType": "AXIEZ"}
    assert expires == "2026-11-20T12:00:00Z"
    assert store.save(s3, "bucket", user_id="u1", session_id="s1", job_id="j2", evidence=evidence,
                      used_ids=set(), filters={}, sources=[], now=NOW, days=7) is None


def test_s4_save_failure_does_not_fail_the_job():
    s3 = Mock()
    s3.put_object.side_effect = RuntimeError("denied")
    job = {"userId": "u1", "sessionId": "s1", "jobId": "j1", "filters": {}}
    result = {"_evidence": [{"id": "E1", "uri": "u", "text": "t", "metadata": {}}], "_usedIds": {"E1"},
              "research": {"sources": ["document"]}}
    assert worker._save_evidence(s3, "bucket", job, result, 7) is None


def _stream(deleted=True, role="assistant", job="j1"):
    image = {"deleted": {"BOOL": deleted}, "role": {"S": role}, "userId": {"S": "u1"}, "sessionId": {"S": "s1"}}
    if job:
        image["researchJobId"] = {"S": job}
    return {"eventName": "MODIFY", "dynamodb": {"NewImage": image, "SequenceNumber": "1"}}


def test_s5_conversation_delete_removes_the_round(monkeypatch):
    monkeypatch.setenv(store.BUCKET_ENV, "bucket")
    s3 = Mock()
    result = cleanup.lambda_handler({"Records": [_stream(), _stream(deleted=False), _stream(role="user"),
                                                 _stream(job=None)]}, None, s3=s3)
    s3.delete_object.assert_called_once_with(Bucket="bucket", Key="evidence/u1/s1/j1.json")
    assert result == {"batchItemFailures": []}
    s3.delete_object.side_effect = RuntimeError("x")
    assert cleanup.lambda_handler({"Records": [_stream()]}, None, s3=s3) == {
        "batchItemFailures": [{"itemIdentifier": "1"}]}


def test_s5_sweep_deletes_rounds_whose_answer_row_is_gone_or_deleted():
    s3 = Mock()
    old = NOW - timedelta(hours=1)
    s3.list_objects_v2.return_value = {"Contents": [
        {"Key": "evidence/u1/s1/live.json", "LastModified": old},
        {"Key": "evidence/u1/s1/legacy.json", "LastModified": old},
        {"Key": "evidence/u1/s1/deleted.json", "LastModified": old},
        {"Key": "evidence/u1/s1/missing.json", "LastModified": old},
        {"Key": "evidence/u1/s1/other.json", "LastModified": old},
        {"Key": "evidence/u1/s1/fresh.json", "LastModified": NOW - timedelta(minutes=2)},
        {"Key": "evidence/odd.json", "LastModified": old},
    ]}
    # F21: 回答の行は ID ではなく researchJobId で探す（新 ID `<質問の ID>_research` と旧 ID `research-<jobId>` の両方）
    rows = {"live": {"userId": "u1"}, "legacy": {"userId": "u1"},
            "deleted": {"userId": "u1", "deleted": True}, "other": {"userId": "u2"}}
    chatlogs = Mock()
    chatlogs.query.side_effect = lambda **kwargs: {
        "Items": [rows[kwargs["ExpressionAttributeValues"][":job"]]]
        if kwargs["ExpressionAttributeValues"][":job"] in rows else []}
    result = cleanup.sweep(s3, chatlogs, "bucket", now=NOW)
    deleted = sorted(call.kwargs["Key"] for call in s3.delete_object.call_args_list)
    assert deleted == ["evidence/u1/s1/deleted.json", "evidence/u1/s1/missing.json", "evidence/u1/s1/other.json"]
    assert result == {"checked": 7, "deleted": 3}


# ---------------------------------------------------------------- 2'-e 会話の続き

JOB = {"userId": "u1", "sessionId": "s1", "jobId": "j-now", "userMessageId": "m-now"}


def _row(job_id, ts, **extra):
    return {"role": "assistant", "userId": "u1", "responseType": "research", "evidenceStored": True,
            "researchJobId": job_id, "timestamp": ts,
            "evidenceExpiresAt": (NOW + timedelta(days=1)).isoformat().replace("+00:00", "Z"), **extra}


def test_e1_reads_at_most_two_live_rounds_of_the_same_user():
    items = [_row("j1", "2026-11-13T01"), _row("j2", "2026-11-13T02"), _row("j3", "2026-11-13T03"),
             _row("j4", "2026-11-13T04", deleted=True), _row("j5", "2026-11-13T05", userId="other"),
             _row("j6", "2026-11-13T06", evidenceExpiresAt="2026-11-01T00:00:00Z"),
             _row("j-now", "2026-11-13T07")]
    assert [row["researchJobId"] for row in store.previous_rounds(items, JOB, NOW)] == ["j3", "j2"]


def test_e8_previous_question_only():
    items = [{"role": "user", "userId": "u1", "researchJobId": "j1", "messageId": "m1", "content": "AXIEZの寸法は？",
              "timestamp": "2026-11-13T01"},
             {"role": "user", "userId": "u1", "researchJobId": "j-now", "messageId": "m-now", "content": "それの重量は？",
              "timestamp": "2026-11-13T02"},
             {"role": "assistant", "userId": "u1", "researchJobId": "j1", "content": "回答の本文", "timestamp": "t"}]
    assert store.previous_question(items, JOB) == "AXIEZの寸法は？"
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]}, [_doc("s3://b/a.pdf")])
    _run(app, question="それの重量は？", previous_question="AXIEZの寸法は？")
    plan_input = app.calls[0][1]
    assert "<previous_conversation" in plan_input and "AXIEZの寸法は？" in plan_input and "回答の本文" not in plan_input


def _prev(uri, text, page=5.0, model="AXIEZ", kind="document", **extra):
    return {"id": "E9", "sourceKind": kind, "uri": uri, "documentName": uri.rsplit("/", 1)[-1], "text": text,
            "textHash": "old", "metadata": {"model_type": model, "category": "spec",
                                            "x-amz-bedrock-kb-document-page-number": page}, **extra}


def test_e3_e4_previous_evidence_is_filtered_by_conditions_and_location():
    current = [{"uri": "s3://b/a.pdf", "sourceKind": "document",
                "metadata": {"x-amz-bedrock-kb-document-page-number": 3.0}}]
    rows = [_prev("s3://b/a.pdf", "古い本文", page=3.0), _prev("s3://b/n.pdf", "NEXCUBEの本文", model="NEXCUBE"),
            _prev("s3://b/g.pdf", "共通の本文", model="*"), _prev("s3://b/x.pdf", "法令の本文", kind="law"),
            _prev("s3://b/k.pdf", "AXIEZの本文")]
    stats = {"used": 0, "droppedByCondition": 0, "droppedByHash": 0}
    kept = store.select_previous(rows, current, sources=["document"], filters={"modelType": "AXIEZ"},
                                 model_matches=lambda metadata, model: metadata.get("model_type") == model,
                                 stats=stats)
    assert [row["uri"] for row in kept] == ["s3://b/g.pdf", "s3://b/k.pdf"]
    assert stats == {"used": 2, "droppedByCondition": 2, "droppedByHash": 1}


def test_e5_e6_previous_evidence_is_used_but_not_listed():
    previous = [_prev("s3://b/old.pdf", "前の回の根拠の本文です")]
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"),
                                               _claim("前の回の内容です", ("E2",), "前の回の根拠の本文です"))],
                "research_check": [json.dumps({"supportedClaims": ["C1", "C2"]})]},
               [_doc("s3://b/a.pdf")])
    result, trace = _run(app, previous_rows=previous)
    content = result["content"]
    listed = content.split("■根拠資料", 1)[1]
    assert "old.pdf p.5・前の回の資料" in content and "old.pdf" not in listed
    rows = result["research"]["evidence"]
    assert [(row["id"], row["round"]) for row in rows] == [("E1", "current"), ("E2", "previous")]
    assert [doc.get("round") for doc in result["sourceDocuments"]] == [None, "previous"]
    assert trace["previous"]["used"] == 1


def test_e7_store_off_reads_no_evidence_but_still_the_question():
    chatlogs = Mock()
    chatlogs.query.return_value = {"Items": []}
    rows, question, research_question = worker._previous_context(chatlogs, None, "", JOB, NOW, store_enabled=False,
                                                                 current_question="q")
    assert rows == [] and question == [] and research_question == "q"


def test_e9_answer_to_a_clarify_is_researched_with_the_original_question():
    job = {**JOB, "userMessageId": "m3"}
    items = [
        {"role": "user", "userId": "u1", "messageId": "m1", "timestamp": "2026-11-13T13:35:00Z",
         "content": "KMで戸短検出してかごが動かなくなりました。対策を教えて。"},
        {"role": "assistant", "userId": "u1", "messageId": "m2", "timestamp": "2026-11-13T13:36:00Z",
         "responseType": "clarify", "content": "追加で教えてください"},
        {"role": "user", "userId": "u1", "messageId": "m3", "timestamp": "2026-11-13T13:36:30Z",
         "content": "KM-LDです。", "researchJobId": "j-now"},
    ]
    combined = store.clarified_question(items, job, "KM-LDです。")
    assert combined == "KMで戸短検出してかごが動かなくなりました。対策を教えて。\n（聞き返しへの返事）KM-LDです。"
    # 直前が聞き返しでなければ今回の質問のまま
    items[1]["responseType"] = "research"
    assert store.clarified_question(items, job, "KM-LDです。") == "KM-LDです。"
    # 削除された会話の行は使わない
    items[1]["responseType"] = "clarify"
    items[0]["deleted"] = True
    assert store.clarified_question(items, job, "KM-LDです。") == "KM-LDです。"


def test_e9_worker_uses_the_combined_question():
    chatlogs = Mock()
    chatlogs.query.return_value = {"Items": [
        {"role": "user", "userId": "u1", "messageId": "m1", "timestamp": "t1", "content": "戸短検出で止まる"},
        {"role": "assistant", "userId": "u1", "messageId": "m2", "timestamp": "t2", "responseType": "clarify"},
        {"role": "user", "userId": "u1", "messageId": "m-now", "timestamp": "t3", "content": "KM-LDです。",
         "researchJobId": "j-now"},
    ]}
    rows, previous, question = worker._previous_context(chatlogs, None, "", JOB, NOW, False, "KM-LDです。")
    assert rows == [] and question == "戸短検出で止まる\n（聞き返しへの返事）KM-LDです。"


# ---------------------------------------------------------------- 2'-f コンセプトに照らした追加（F1〜F12）

def _next(action, **fields):
    return {"action": action, **fields}


def _judge_next(statuses, next_step):
    return json.dumps({"coverage": [
        {"aspect": aspect, "status": status, "evidenceId": eid, "quoteIndex": 0 if eid else None}
        for aspect, status, eid in statuses], "next": next_step}, ensure_ascii=False)


def test_f1_recent_turns_cross_modes_and_skip_deleted_and_current():
    job = {**JOB, "userMessageId": "m5"}
    items = [
        {"role": "user", "userId": "u1", "messageId": "m1", "timestamp": "t1", "content": "古い質問", "deleted": True},
        {"role": "assistant", "userId": "u1", "messageId": "m2", "timestamp": "t2", "content": "古い回答", "deleted": True},
        {"role": "user", "userId": "u1", "messageId": "m3", "timestamp": "t3", "content": "AXIEZの寸法は？"},
        {"role": "assistant", "userId": "u1", "messageId": "m4", "timestamp": "t4", "content": "通常モードの回答"},
        {"role": "user", "userId": "u1", "messageId": "m5", "timestamp": "t5", "content": "それの重量は？"},
    ]
    assert store.recent_turns(items, job) == [{"question": "AXIEZの寸法は？", "answer": "通常モードの回答"}]


def test_f1_plan_resolves_references_and_the_answer_never_reaches_synthesis():
    searches = []
    plan = _plan(resolvedQuestion="AXIEZの重量は？")
    app = _app({"research_plan": [plan], "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    conversation = [{"question": "AXIEZの寸法は？", "answer": "過去の回答の本文" + "あ" * 700}]
    _run(app, question="それの重量は？", conversation=conversation)
    plan_input = app.calls[0][1]
    assert "過去の回答は根拠ではない" in plan_input and "過去の回答の本文" in plan_input
    assert "あ" * 601 not in plan_input
    assert searches[0] == "AXIEZの重量は？"
    synthesis_input = [text for name, text in app.calls if name == "research_synthesis"][0]
    assert "過去の回答の本文" not in synthesis_input and "AXIEZの重量は？" in synthesis_input


def test_f2_doc_page_adds_only_the_page_and_its_neighbours():
    initial = [_doc("s3://b/a.pdf", page=1.0)]
    page_hits = [_doc("s3://b/a.pdf", f"ページ{p}の手順の続きの本文", page=float(p)) for p in (4, 5, 6, 9)]
    page_hits.append(_doc("s3://b/b.pdf", "別資料の5ページ目の本文", page=5.0))
    calls = []

    def query_knowledge_base(query, **kwargs):
        calls.append(query)
        rows = page_hits if query.startswith("a.pdf") else initial
        return {"retrievalResults": [dict(r) for r in rows]}

    step = _next("doc_page", documentName="a.pdf", pageNumber=5, query="手順")
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_next([("A1", "missing", None)], step),
                                   _judge_next([("A1", "missing", None)], None)]},
               [_doc("s3://b/a.pdf")])
    app.query_knowledge_base = query_knowledge_base
    result, trace = _run(app)
    pages = sorted((row["documentName"], row["page"]) for row in result["research"]["evidence"])
    assert pages == [("a.pdf", 1), ("a.pdf", 4), ("a.pdf", 5), ("a.pdf", 6)]
    assert calls[-1] == "a.pdf 手順" and trace["judge"][1]["added"] == 3


def test_f3_retries_stop_when_nothing_new_and_never_repeat_a_query():
    searches = []
    step = _next("retry_search", query="別の語", target="document")
    judge = _judge_next([("A1", "missing", None)], step)
    app = _app({"research_plan": [_plan()], "research_judge": [judge, judge, judge, judge]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    _, trace = _run(app)
    assert searches.count("別の語") == 1
    assert [row["round"] for row in trace["judge"]] == ["initial", "rejudge"]
    assert trace["judge"][0]["stopped"] == "no_new_evidence"


def _clarify_judge():
    return _judge_next([("A1", "missing", None)],
                       _next("clarify", clarifyQuestions=["機種は何ですか？", "いつ発生しますか？"]))


def test_f4_clarify_midway_without_synthesis():
    app = _app({"research_plan": [_plan()], "research_judge": [_clarify_judge()]}, [_doc("s3://b/a.pdf")])
    result, trace = _run(app)
    assert [name for name, _ in app.calls] == ["research_plan", "research_judge"]
    assert result["clarifyQuestions"] == ["機種は何ですか？", "いつ発生しますか？"]
    assert result["research"]["responseType"] == "clarify" and "- 機種は何ですか？" in result["content"]
    assert trace["stopReason"] == "clarify"


def test_f4_no_second_clarify_on_the_answer_to_a_clarify():
    app = _app({"research_plan": [_plan()], "research_judge": [_clarify_judge()]}, [_doc("s3://b/a.pdf")])
    result, _ = _run(app, allow_clarify=False)
    assert "<no_clarify/>" in app.calls[1][1]
    assert result["research"]["responseType"] == "not_found" and "clarifyQuestions" not in result


def test_f4_clarify_is_saved_like_a_normal_clarify():
    app = SimpleNamespace(chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *a: {}),
                          _dynamodb_compatible=lambda value: value)
    job = {"jobId": "j1", "sessionId": "s1", "userId": "u1", "filters": {"context": {"requestId": "r"}, "sources": []}}
    result = {"content": "c", "citations": [], "sourceDocuments": [], "research": {"searchCount": 1},
              "clarifyQuestions": ["機種は？"]}
    with patch.object(worker.job_store, "complete_research_job") as complete:
        worker._complete(Mock(), "jobs", "chatlogs", job, "lease", result, app)
    message = complete.call_args.kwargs["message"]
    assert message["responseType"] == "clarify" and message["clarifyQuestions"] == ["機種は？"]
    assert message["queryFilters"] == {}


def test_f5_knowhow_hints_reach_the_first_document_query():
    searches = []
    cards = [{"knowledgeId": "K-1", "cardVersion": 1, "title": "t", "status": "published", "modelFit": "matched",
              "body": CARD_TEXT}]
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")], cards=cards, search_calls=searches)
    app.derive_kb_hints = lambda found: ["IN-EL-08-93"] if found else []
    _run(app, filters={"sources": ["document", "knowhow"]})
    assert searches[0].endswith(" IN-EL-08-93")


def test_f6_f7_answer_groups_perspectives_and_lists_only_cited_documents():
    plan = _plan([{"kind": "technical", "question": "寸法"}, {"kind": "legal", "question": "届出"}])
    unknown = [{"point": "最新版の寸法", "howToConfirm": "据付図の最新版"}]
    app = _app({"research_plan": [plan],
                "research_judge": [_judge(("A1", "direct", "E1"), ("A2", "direct", "E3"))],
                "research_synthesis": [json.dumps({"claims": [
                    _claim("寸法は図面で確認します", section="model", model="AXIEZ"),
                    _claim("建築確認の申請が必要です", ("E3",), LAW_TEXT, "A2", section="model"),
                ], "unknownPoints": unknown}, ensure_ascii=False)],
                "research_check": [json.dumps({"supportedClaims": ["C1", "C2"]})]},
               [_doc("s3://b/a.pdf"), _doc("s3://b/unused.pdf", "使わない資料の本文です")], law=[("第6条", LAW_TEXT)])
    result, _ = _run(app, filters={"sources": ["document", "law"]})
    content = result["content"]
    assert "■観点ごとの事実" in content and "▼技術資料（AXIEZ）" in content and "▼法令" in content
    assert content.index("▼技術資料（AXIEZ）") < content.index("寸法は図面で確認します") < content.index("▼法令")
    assert "- 最新版の寸法\n  → 確認するもの: 据付図の最新版" in content
    listed = content.split("■根拠資料", 1)[1]
    assert "a.pdf p.3" in listed and "unused.pdf" not in listed and "ほかに 1 件の資料" in listed
    assert all("unused.pdf" not in str(doc) for doc in result["sourceDocuments"])


def test_f7_not_found_lists_documents_found_by_search():
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")])
    result, _ = _run(app)
    assert "■検索で見つかった資料（裏付けには使えませんでした）\n- a.pdf p.3" in result["content"]


def test_f8_model_notices():
    import question_model

    def run(filters):
        app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
                   [_doc("s3://b/a.pdf")])
        return _run(app, filters=filters)[0]["content"]

    assert run({"modelType": "AXIEZ", "context": {"modelSource": "question"}}).startswith(question_model.notice("AXIEZ"))
    assert run({}).startswith(worker.UNSPECIFIED_MODEL_NOTICE)
    assert run({"modelType": "AXIEZ", "context": {"modelSource": "screen"}}).startswith("[じっくり調査]")


def test_f9_worker_logs_carry_the_request_id(capsys, monkeypatch):
    monkeypatch.setattr(worker, "_LOG_CONTEXT", {"requestId": "req-1"})
    worker._log("research_x", count=1)
    line = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert line == {"event": "research_x", "requestId": "req-1", "count": 1}


def test_f10_progress_never_goes_back_during_retries():
    steps = []
    step = _next("retry_search", query="かご枠 寸法 図", target="document")
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_next([("A1", "missing", None)], step),
                                   _judge_next([("A1", "missing", None)], None)]},
               [_doc("s3://b/a.pdf")])
    worker.run_research(app, "q", {}, progress=lambda stage, step, **k: steps.append(step),
                        deadline=worker.time.monotonic() + 170)
    first_select = steps.index(3)
    assert min(steps[first_select:]) == 3


def test_f11_title_is_written_only_for_the_first_question():
    app = SimpleNamespace(generate_session_title=lambda q: "見出し", update_session_title=Mock())
    job = {"sessionId": "s1", "userMessageId": "m1", "userId": "u1", "filters": {"context": {"needsTitle": True}}}
    worker._write_title(app, job, "質問")
    app.update_session_title.assert_called_once_with("s1", "m1", "u1", "見出し")
    app.update_session_title.reset_mock()
    worker._write_title(app, {**job, "filters": {"context": {"needsTitle": False}}}, "質問")
    app.update_session_title.assert_not_called()


def test_f12_document_queries_are_normalized():
    searches = []
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    app.normalize_query_text = lambda value: value.replace("ＡＸＩＥＺ", "AXIEZ")
    _run(app, question="ＡＸＩＥＺの寸法")
    assert searches[0] == "AXIEZの寸法"


def test_f8_f9_f11_post_passes_context_and_does_not_write_a_fallback_title(monkeypatch):
    monkeypatch.setenv("CHATLOGS_TABLE", "chatlogs-test")
    monkeypatch.setenv("RESEARCH_WORKER_FUNCTION", "worker")
    chatlogs = Mock()
    resource = Mock()
    resource.Table.return_value = chatlogs
    fake_app = SimpleNamespace(
        generate_session_id=lambda: "s1", generate_message_id=lambda: "m1",
        get_chat_history=lambda *a, **k: [], needs_clarify=lambda *a, **k: (False, []),
        owns_session=lambda *a, **k: True, _fallback_session_title=lambda q: q[:50],
        chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *a: {}),
    )
    body = {"query": "リンクスの寸法は？", "clientRequestId": "550e8400-e29b-41d4-a716-446655440000"}
    event = {**_event(), "httpMethod": "POST", "path": "/dev/rag/research",
             "body": json.dumps(body, ensure_ascii=False)}
    event["requestContext"]["requestId"] = "req-9"
    with (
        patch.object(api, "_load_rag_app", return_value=fake_app),
        patch.object(api, "_get_request_record", return_value=None),
        patch.object(api.boto3, "resource", return_value=resource),
        patch.object(api.boto3, "client", return_value=Mock()),
        patch.object(api.research_job_store, "reserve_research_job") as reserve,
        patch.object(api, "get_daily_quota", return_value={}),
    ):
        result = api._handle_post(event, {}, "u1", Mock(name="t"), Mock())
    assert result["statusCode"] == 202
    context = reserve.call_args.kwargs["filters"]["context"]
    assert context == {"requestId": "req-9", "modelSource": "question", "needsTitle": True}
    saved = chatlogs.put_item.call_args.kwargs["Item"]
    assert "sessionTitle" not in saved and "context" not in saved["queryFilters"]


def test_f13_legal_aspects_are_dropped_when_law_is_not_selected():
    asp = aspects.normalize_aspects([{"kind": "technical", "question": "点検の注意点"},
                                     {"kind": "legal", "question": "法令上の資格要件"}], "漏電の点検の注意点は？",
                                    law_selected=False)
    kept, notes = aspects.limit_to_sources(asp, "漏電の点検の注意点は？", law_selected=False)
    assert [(a["id"], a["kind"]) for a in kept] == [("A1", "technical")] and notes == []
    kept, notes = aspects.limit_to_sources(asp, "点検の届出は必要？", law_selected=False)
    assert [a["kind"] for a in kept] == ["technical", "legal"] and notes == [aspects.LAW_NOT_SELECTED_POINT]
    kept, notes = aspects.limit_to_sources(asp, "漏電の点検の注意点は？", law_selected=True)
    assert len(kept) == 2 and notes == []


def test_f14_legal_claim_without_law_is_kept_as_an_internal_document_statement():
    evidence = [_ev("E1", "document", TEXT)]
    asp = [{"id": "A1", "kind": "legal", "question": "届出"}]
    accepted, rejected = aspects.check_quotes_and_law(
        [{"claimId": "C1", "evidenceIds": ["E1"], "aspectId": "A1", "quote": TEXT}], evidence, asp)
    assert rejected == [] and accepted[0]["aspectId"] is None and accepted[0]["legalWithoutLaw"] is True
    line = worker._claim_line({**accepted[0], "text": "社内では確認する", "section": "model"},
                              {"E1": {**evidence[0], "metadata": {}}})
    assert aspects.LEGAL_WITHOUT_LAW_MARK in line


def test_f15_quotes_tolerate_ocr_noise_and_show_the_document_text():
    text = "過度に発鋪している場合は ポイ≧卜を絞つて発錆状況を確認頂き、判断基準を超過する場合は不発にて報告願います。"
    quote = "ポイントを絞つて発錆状況を確認頂き、判断基準を超過する場合は不発にて報告願います。"
    found = aspects.match_quote(quote, text)
    assert found and "ポイ≧卜" in found
    assert aspects.match_quote("全く別の言い換えで書いた文章になっている", text) is None
    accepted, _ = aspects.check_quotes_and_law(
        [{"claimId": "C1", "evidenceIds": ["E1"], "aspectId": None, "quote": quote}],
        [_ev("E1", "document", text)], [])
    assert "ポイ≧卜" in accepted[0]["quote"]


def test_f16_synthesis_receives_the_model_types_of_the_evidence():
    evidence = [{"metadata": {"model_type": "NEXCUBE"}}, {"metadata": {"model_type": ["AXIEZ", "*"]}},
                {"metadata": {"model_type": "general"}}, {"metadata": {}}]
    assert worker._evidence_model_types(evidence) == ["AXIEZ", "NEXCUBE"]
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]}, [_doc("s3://b/a.pdf")])
    _run(app)
    synthesis_input = [text for name, text in app.calls if name == "research_synthesis"][0]
    assert '<model_types>\n["AXIEZ"]\n</model_types>' in synthesis_input


def test_f17_rejudge_once_before_stopping():
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge(("A1", "missing", None)), _judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]}, [_doc("s3://b/a.pdf")])
    result, trace = _run(app)
    assert [row["round"] for row in trace["judge"]] == ["initial", "rejudge"]
    assert result["research"]["responseType"] == "answer"


def test_f7_all_claims_unsupported_still_links_the_found_documents():
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": []})]}, [_doc("s3://b/a.pdf")])
    result, _ = _run(app)
    assert "■検索で見つかった資料（裏付けには使えませんでした）" in result["content"]
    assert [doc["documentName"] for doc in result["sourceDocuments"]] == ["a.pdf"]


def test_g9_evidence_ids_are_removed_from_unknown_points_but_error_codes_stay():
    assert worker._unknown_point("本資料のE21〜E26には規定が無い") == "本資料には規定が無い"
    assert worker._unknown_point("異常コードE35の原因（E2/E4）") == "異常コードE35の原因"
    assert worker._unknown_point({"point": "根拠E3では不明", "howToConfirm": "資料E5以外"}) == {
        "point": "根拠では不明", "howToConfirm": "資料以外"}


def test_f21_answer_id_follows_the_question_id():
    assert worker.answer_message_id({"jobId": "j1", "userMessageId": "msg_1794582778313_cc4f2d4a"}) ==         "msg_1794582778313_cc4f2d4a_research"
    assert worker.answer_message_id({"jobId": "j1"}) == "research-j1"
    ids = sorted(["msg_1794582618592_d0e4a2be", "msg_1794582618592_d0e4a2be_research",
                  "msg_1794582778313_cc4f2d4a", "msg_1794582778313_cc4f2d4a_research"])
    assert ids == ["msg_1794582618592_d0e4a2be", "msg_1794582618592_d0e4a2be_research",
                   "msg_1794582778313_cc4f2d4a", "msg_1794582778313_cc4f2d4a_research"]


def test_f20_checked_law_articles_are_listed_and_linked_when_unused():
    plan = _plan([{"kind": "technical", "question": "寸法"}, {"kind": "legal", "question": "届出"}])
    app = _app({"research_plan": [plan],
                "research_judge": [_judge(("A1", "direct", "E1"), ("A2", "missing", None))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")], law=[("第129条の10", LAW_TEXT)])
    result, _ = _run(app, filters={"sources": ["document", "law"]})
    content = result["content"]
    assert "■確認した法令の条文（この回答の裏付けには使っていません）\n- 建築基準法 第129条の10" in content
    assert "論点『届出』は根拠で確認できませんでした。 法令の条文 1 件を確認しましたが" in content
    assert any(doc.get("lawCitation") for doc in result["sourceDocuments"])
    assert "ほかに" not in content.split("■根拠資料", 1)[1]


def test_f20_no_law_listing_when_the_question_has_no_legal_aspect():
    app = _app({"research_plan": [_plan([{"kind": "technical", "question": "寸法"}])],
                "research_judge": [_judge(("A1", "direct", "E1"))],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")], law=[("第129条の10", LAW_TEXT)])
    result, _ = _run(app, filters={"sources": ["document", "law"]})
    assert "確認した法令の条文" not in result["content"]
    assert not any(doc.get("lawCitation") for doc in result["sourceDocuments"])


# ---------------------------------------------------------------- F23 再計画・F24 根拠を厚くする

def _judge_full(coverage, new_aspects=(), next_step=None):
    return json.dumps({"coverage": [
        {"aspect": aspect, "status": status, "evidenceId": eid, "quoteIndex": 0 if eid else None,
         "alsoEvidenceIds": list(also)} for aspect, status, eid, also in coverage],
        "newAspects": list(new_aspects), "next": next_step}, ensure_ascii=False)


def test_f23_proposed_aspects_are_checked():
    evidence = [_ev("E1", "document", TEXT), _ev("E2", "law", LAW_TEXT)]
    asp = [{"id": "A1", "kind": "technical", "question": "寸法"}]
    raw = [{"kind": "legal", "question": "建築確認の申請は必要か", "evidenceId": "E2", "quoteIndex": 0},
           {"kind": "technical", "question": "寸法", "evidenceId": "E1", "quoteIndex": 0},          # 既存と同じ
           {"kind": "technical", "question": "根拠のない論点", "evidenceId": "E9", "quoteIndex": 0}]  # 根拠なし
    added = aspects.proposed_aspects(raw, asp, evidence, law_selected=True)
    assert [(a["kind"], a["question"], a["addedBy"]) for a in added] == [("legal", "建築確認の申請は必要か", "replan")]
    assert aspects.proposed_aspects(raw[:1], asp, evidence, law_selected=False) == []
    full = [{"id": f"A{i}", "kind": "technical", "question": f"q{i}"} for i in range(1, 7)]
    assert aspects.proposed_aspects(raw[:1], full, evidence, law_selected=True) == []


def test_f23_a_law_found_by_search_adds_a_legal_aspect_and_searches_again():
    proposal = {"kind": "legal", "question": "設置に届出は必要か", "evidenceId": "E2", "quoteIndex": 0}
    app = _app({"research_plan": [_plan([{"kind": "technical", "question": "寸法"}])],
                "research_judge": [
                    _judge_full([("A1", "direct", "E1", ["E1"])], new_aspects=[proposal]),
                    _judge_full([("A1", "direct", "E1", []), ("A2", "direct", "E2", [])])],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"),
                                               _claim("建築確認の申請が必要です", ("E2",), LAW_TEXT, "A2"))],
                "research_check": [json.dumps({"supportedClaims": ["C1", "C2"]})]},
               [_doc("s3://b/a.pdf")], law=[("第6条", LAW_TEXT)])
    result, trace = _run(app, filters={"sources": ["document", "law"]})
    assert [(a["id"], a["kind"], a.get("addedBy")) for a in result["research"]["aspects"]] == [
        ("A1", "technical", None), ("A2", "legal", "replan")]
    law_queries = [call.args[0] for call in app.query_law_knowledge_base.call_args_list]
    assert "設置に届出は必要か" in law_queries
    assert trace["judge"][1]["round"] == "replan1"
    assert any(doc.get("lawCitation") for doc in result["sourceDocuments"])


def test_f24_thin_aspect_is_corroborated_once_and_the_single_source_is_noted():
    searches = []
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_full([("A1", "direct", "E1", [])])],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")], search_calls=searches)
    base = app.query_knowledge_base

    def query_knowledge_base(query, **kwargs):
        response = base(query, **kwargs)
        if query == TEXT:  # 確かめの検索（裏付けの本文の抜粋）で別の資料が見つかる
            response["retrievalResults"].append(_doc("s3://b/second.pdf", "別の資料でも据付時のかご枠の寸法は図面で確認"))
        return response

    app.query_knowledge_base = query_knowledge_base
    result, trace = _run(app)
    rounds = [row["round"] for row in trace["judge"]]
    assert rounds[:2] == ["initial", "corroborate1"]
    assert searches.count(TEXT) == 1
    research = result["research"]
    assert research["responseType"] == "answer"  # 1 件だけの注意書きは未確認の点ではない
    assert research["singleSourceNotes"] == ["論点『AXIEZの据付寸法は？』を述べた資料は 1 件だけでした（a.pdf）。"]
    assert "- 論点『AXIEZの据付寸法は？』を述べた資料は 1 件だけでした（a.pdf）。" in result["content"]


def test_f24_no_corroboration_when_another_document_already_supports():
    searches = []
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_full([("A1", "direct", "E1", ["E2"])])],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します", ("E1", "E2")))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf"), _doc("s3://b/b.pdf", "別の資料でも据付時のかご枠の寸法は図面のとおりに確認する")],
               search_calls=searches)
    result, trace = _run(app)
    assert [row["round"] for row in trace["judge"]] == ["initial"]
    assert result["research"]["singleSourceNotes"] == []
    synthesis_input = [text for name, text in app.calls if name == "research_synthesis"][0]
    assert synthesis_input  # まとめの指示（最大 5 件）はプロンプトに入る
    assert "すべて（最大5件）evidenceIds" in worker.SYNTHESIS_PROMPT


def test_t3_corroboration_query_from_evidence_is_not_kept_in_the_trace():
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_full([("A1", "direct", "E1", [])])],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]}, [_doc("s3://b/a.pdf")])
    result, state = _run(app)
    dumped = json.dumps(research_trace.build(state, evidence=result["_evidence"]), ensure_ascii=False)
    assert TEXT not in dumped and "（根拠の抜粋" in dumped


def test_f23_other_model_aspects_follow_the_model_source():
    evidence = [_ev("E1", "document", TEXT)]
    asp = [{"id": "A1", "kind": "technical", "question": "戸短検出の対策"}]
    raw = [{"kind": "technical", "question": "AXIEZ-LINKsでサービスカット階の戸短検出はどうなるか", "evidenceId": "E1", "quoteIndex": 0},
           {"kind": "technical", "question": "KM-LDのラッチ有無はどう決まるか", "evidenceId": "E1", "quoteIndex": 0}]
    # 画面で選んだ機種: 別の機種を名指しする論点は足さない
    added = aspects.proposed_aspects(raw, asp, evidence, law_selected=False, model_type="NEXCUBE", model_source="screen")
    assert [a["question"] for a in added] == ["KM-LDのラッチ有無はどう決まるか"]
    # 質問から読み取った機種: 足し、その論点の検索は名指しされた機種で絞る
    added = aspects.proposed_aspects(raw, asp, evidence, law_selected=False, model_type="NEXCUBE", model_source="question")
    assert [(a["question"], a.get("searchModel")) for a in added] == [
        ("AXIEZ-LINKsでサービスカット階の戸短検出はどうなるか", "AXIEZ-LINKs"), ("KM-LDのラッチ有無はどう決まるか", None)]


def test_f23_other_model_aspect_is_searched_with_that_model():
    filters_seen = []
    proposal = {"kind": "technical", "question": "AXIEZ-LINKsでサービスカット階の戸短検出はどうなるか",
                "evidenceId": "E1", "quoteIndex": 0}
    app = _app({"research_plan": [_plan()],
                "research_judge": [_judge_full([("A1", "direct", "E1", ["E1"])], new_aspects=[proposal]),
                                   _judge_full([("A1", "direct", "E1", ["E1"]), ("A2", "missing", None, [])])],
                "research_synthesis": [_claims(_claim("寸法は図面で確認します"))],
                "research_check": [json.dumps({"supportedClaims": ["C1"]})]},
               [_doc("s3://b/a.pdf")])
    base = app.query_knowledge_base

    def query_knowledge_base(query, **kwargs):
        filters_seen.append((query, dict(kwargs.get("filters") or {})))
        return base(query, **kwargs)

    app.query_knowledge_base = query_knowledge_base
    _run(app, filters={"modelType": "NEXCUBE", "context": {"modelSource": "question"}})
    replan = [f for q, f in filters_seen if q.startswith("AXIEZ-LINKs")]
    assert replan == [{"modelType": "AXIEZ-LINKs"}]
    assert all(f == {"modelType": "NEXCUBE"} for q, f in filters_seen if not q.startswith("AXIEZ-LINKs"))


# ---------------------------------------------------------------- Codex 差分レビュー（10e57172）の指摘

def test_review1_completion_requires_the_question_row_to_be_live():
    """指摘 1: 回答の保存は、質問の行が消されていないことをトランザクションで確かめる。"""
    app = SimpleNamespace(chatlog_metric_keys=SimpleNamespace(metric_day_keys=lambda *a: {}),
                          _dynamodb_compatible=lambda value: value)
    job = {"jobId": "j1", "sessionId": "s1", "userId": "u1", "userMessageId": "m1", "filters": {}}
    result = {"content": "c", "citations": [], "sourceDocuments": [], "research": {"searchCount": 1}}
    with patch.object(worker.job_store, "complete_research_job") as complete:
        worker._complete(Mock(), "jobs", "chatlogs", job, "lease", result, app)
    assert complete.call_args.kwargs["question_message_id"] == "m1"


def _failing_law_app(**kwargs):
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")], law=[("第1条", LAW_TEXT)], **kwargs)
    app.query_law_knowledge_base = Mock(side_effect=TimeoutError("law kb timeout"))
    return app


def test_review4_all_selected_sources_failing_fails_the_job():
    """指摘 4: 選んだ検索先（法令だけ）がすべて失敗したら「見つからない」で完了させず、ジョブを失敗にする（枠を返す）。"""
    app = _failing_law_app()
    with pytest.raises(RuntimeError):
        _run(app, filters={"sources": ["law"]})


def test_review4_law_failures_are_counted_when_documents_succeed():
    """指摘 4: 技術資料が取れていれば調査は続けるが、法令の検索の失敗は searchFailures に数える。"""
    app = _failing_law_app()
    result, _ = _run(app, filters={"sources": ["document", "law"]})
    assert result["research"]["searchFailures"] >= 1  # 計画に lawQuery が無いので法令の初回の検索は 1 本


def test_knowhow_failures_are_not_overwritten_by_the_document_search():
    """技術資料とノウハウを選び、ノウハウの索引の読み込みだけが失敗しても、searchFailures に数える。"""
    app = _app({"research_plan": [_plan()], "research_judge": [_judge(("A1", "missing", None))]},
               [_doc("s3://b/a.pdf")], cards=[])
    app.load_index = Mock(side_effect=RuntimeError("index unavailable"))
    result, _ = _run(app, filters={"sources": ["document", "knowhow"]})
    assert result["research"]["searchFailures"] >= 1


def test_review6_session_items_skip_rows_past_their_ttl(monkeypatch):
    """指摘 6: TTL が切れて物理削除を待っている行は、調査の文脈（直前の会話・前の回）に入れない。"""
    monkeypatch.setattr(store.time, "time", lambda: 2_000_000_000)
    chatlogs = Mock()
    chatlogs.query.return_value = {"Items": [
        {"messageId": "m1", "role": "user", "userId": "u1", "content": "古い質問", "ttl": 1_999_999_999},
        {"messageId": "m2", "role": "user", "userId": "u1", "content": "今の質問", "ttl": 2_000_000_100},
        {"messageId": "m3", "role": "user", "userId": "u1", "content": "TTL の無い行"},
    ]}
    items = store.session_items(chatlogs, "s1")
    assert [item["messageId"] for item in items] == ["m2", "m3"]
    assert "#ttl" in chatlogs.query.call_args.kwargs["ProjectionExpression"]


def test_review7_previous_knowhow_is_not_reused():
    """指摘 7: 保存した前の回のノウハウは、今の公開状態を確かめられないので再利用しない（撤回・差し替えを使わない）。"""
    rows = [_prev("knowhow://K-1", "撤回されたかもしれないカード", kind="knowhow",
                  knowhow={"knowledgeId": "K-1", "cardVersion": 1}),
            _prev("s3://b/k.pdf", "AXIEZの本文")]
    stats = {"used": 0, "droppedByCondition": 0, "droppedByHash": 0}
    kept = store.select_previous(rows, [{"uri": "s3://b/other.pdf", "sourceKind": "document", "metadata": {}}],
                                 sources=["document", "knowhow"], filters={},
                                 model_matches=lambda metadata, model: True, stats=stats)
    assert [row["uri"] for row in kept] == ["s3://b/k.pdf"]
    assert stats["droppedByCondition"] == 1
