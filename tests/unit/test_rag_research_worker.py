import importlib.util
import json
import re
import sys
from pathlib import Path
from types import SimpleNamespace
from botocore.exceptions import ClientError


ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"
sys.path.insert(0, str(RAG_DIR))
SPEC = importlib.util.spec_from_file_location("research_worker_test", RAG_DIR / "research_worker.py")
research_worker = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = research_worker
SPEC.loader.exec_module(research_worker)


import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _fake_model_clients(monkeypatch):
    """本物の Bedrock クライアントを作らない（読み取りの上限だけを持つ偽物）。"""
    monkeypatch.setattr(research_worker, "_model_clients", {})
    monkeypatch.setattr(research_worker, "_new_model_client", lambda region, timeout: SimpleNamespace(read_timeout=timeout))


JUDGE_ALL_DIRECT = json.dumps({"coverage": [
    {"aspect": "A1", "status": "direct", "evidenceId": "E1", "quoteIndex": 0},
]})


def _routed(outputs, judge=JUDGE_ALL_DIRECT):
    """モデル呼び出しを call_name で振り分ける（論点の判定 research_judge は既定で全論点 direct）。"""
    def invoke_generation(*args, **kwargs):
        if kwargs.get("call_name") == "research_judge":
            return judge, {}, None
        return next(outputs), {}, None
    return invoke_generation


def _result(uri, text, model_type="AXIEZ", score=0.8):
    return {
        "score": score,
        "content": {"text": text},
        "metadata": {"uri": uri, "model_type": model_type, "page": "4"},
    }


def test_parse_model_json_accepts_fenced_json_only():
    assert research_worker.parse_model_json('```json\n{"claims": []}\n```') == {"claims": []}
    assert research_worker.parse_model_json("not json") is None


def test_normalize_plan_falls_back_to_two_queries():
    plan = research_worker.normalize_plan({}, "火管の動作は？", lambda value: value + " 火災管制")

    assert len(plan["searches"]) == 2
    assert plan["searches"][0]["query"] == "火管の動作は？"
    assert plan["searches"][1]["query"] == "火管の動作は？ 火災管制"


def test_select_evidence_applies_threshold_dedup_and_per_document_limit():
    results = [
        _result("s3://bucket/a.pdf", f"same {index}") for index in range(5)
    ] + [
        _result("s3://bucket/a.pdf", "same 0"),
        _result("s3://bucket/b.pdf", "weak", score=0.2),
        _result("s3://bucket/c.pdf", "valid"),
    ]

    selected = research_worker.select_research_evidence(
        results, lambda item: item["content"]["text"], "uri"
    )

    assert len(selected) == 4
    assert [item["id"] for item in selected] == ["E1", "E2", "E3", "E4"]
    assert sum(item["uri"].endswith("a.pdf") for item in selected) == 3
    assert all(item["text"] != "weak" for item in selected)


def test_claim_validation_rejects_unknown_evidence_and_model_mismatch():
    evidence = [{
        "id": "E1", "metadata": {"model_type": "AXIEZ"}, "uri": "s3://b/a.pdf",
        "text": "値は10です", "score": 0.9,
    }]
    claims = [
        {"text": "値は10", "evidenceIds": ["E1"], "modelType": "AXIEZ", "section": "model"},
        {"text": "値は20", "evidenceIds": ["E2"], "modelType": "AXIEZ", "section": "model"},
        {"text": "別機種", "evidenceIds": ["E1"], "modelType": "NEXCUBE", "section": "model"},
    ]

    valid, rejected = research_worker.validate_claims(claims, evidence)

    assert [claim["claimId"] for claim in valid] == ["C1"]
    assert [claim["claimId"] for claim in rejected] == ["C2", "C3"]


def test_run_research_runs_plan_search_synthesis_and_verification():
    model_outputs = iter([
        json.dumps({
            "kind": "comparison", "risk": "low", "models": ["AXIEZ"],
            "searches": [
                {"query": "AXIEZ 制御仕様", "purpose": "仕様"},
                {"query": "AXIEZ 据付資料", "purpose": "手順"},
            ],
        }, ensure_ascii=False),
        json.dumps({
            "claims": [{
                # 検索は並列なので、どちらの資料が E1 になるかは決まらない。両方を引く
                "text": "制御仕様を確認できます", "evidenceIds": ["E1", "E2"],
                "modelType": "AXIEZ", "section": "conclusion", "quote": "根拠 a の制御仕様の記述",
            }],
            "unknownPoints": [],
        }, ensure_ascii=False),
        json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": []}),
    ])
    search_queries = []

    invoke_generation = _routed(model_outputs)

    def query_knowledge_base(query, **kwargs):
        search_queries.append(query)
        suffix = "a" if len(search_queries) % 2 else "b"
        return {"retrievalResults": [_result(f"s3://bucket/{suffix}.pdf", f"根拠 {suffix} の制御仕様の記述")]}

    fake_app = SimpleNamespace(
        BEDROCK_MODEL_ID="global.anthropic.claude-sonnet-5",
        bedrock_runtime=object(),
        invoke_generation=invoke_generation,
        expand_query_abbreviations=lambda value: value,
        query_knowledge_base=query_knowledge_base,
        merge_retrieval_results=lambda *groups: [item for group in groups for item in group],
        chunk_text=lambda item: item["content"]["text"],
        KB_PROFILE=SimpleNamespace(source_uri_key="uri"),
        extract_citations_from_selected=lambda items: (["a.pdf"], [{"documentName": "a.pdf"}]),
        extract_page_number=lambda metadata: 4,
    )
    progress_events = []

    result = research_worker.run_research(
        fake_app, "AXIEZの制御仕様は？", {},
        progress=lambda *args, **kwargs: progress_events.append((args, kwargs)),
        deadline=research_worker.time.monotonic() + 60,
    )

    assert len(search_queries) == 3
    assert result["research"]["searchCount"] == 3
    assert result["research"]["evidenceCount"] == 2
    assert result["research"]["claims"][0]["text"] == "制御仕様を確認できます"
    assert "■結論" in result["content"]
    assert [event[0][0] for event in progress_events] == [
        "planning", "searching", "searching", "searching", "searching",
        "selecting", "synthesizing", "checking",
    ]
    assert [event[1]["done"] for event in progress_events if event[0][0] == "searching"] == [0, 1, 2, 3]


def test_run_research_returns_non_compositional_answer_without_evidence():
    plan = json.dumps({"kind": "single", "risk": "low", "models": [], "searches": [
        {"query": "質問の検索", "purpose": "直接"}, {"query": "質問の検索2", "purpose": "補助"},
    ]}, ensure_ascii=False)
    outputs = iter([plan])
    fake_app = SimpleNamespace(
        BEDROCK_MODEL_ID="model", bedrock_runtime=object(),
        invoke_generation=lambda *args, **kwargs: (next(outputs), {}, None),
        expand_query_abbreviations=lambda value: value,
        query_knowledge_base=lambda *args, **kwargs: {"retrievalResults": []},
        merge_retrieval_results=lambda *groups: [],
        chunk_text=lambda item: item["content"]["text"],
        KB_PROFILE=SimpleNamespace(source_uri_key="uri"),
        extract_page_number=lambda metadata: None,
    )

    result = research_worker.run_research(
        fake_app, "質問", {}, progress=lambda *args, **kwargs: None,
        deadline=research_worker.time.monotonic() + 60,
    )

    assert result["research"]["evidenceCount"] == 0
    assert "作文" not in result["content"]
    assert "根拠資料は見つかりませんでした" in result["content"]


def _fake_app(outputs, results, handled=()):
    return SimpleNamespace(
        BEDROCK_MODEL_ID="global.anthropic.claude-sonnet-5", bedrock_runtime=object(),
        invoke_generation=_routed(outputs),
        expand_query_abbreviations=lambda value: value,
        query_knowledge_base=lambda *args, **kwargs: {"retrievalResults": results},
        merge_retrieval_results=lambda *groups: [item for group in groups for item in group],
        chunk_text=lambda item: item["content"]["text"],
        KB_PROFILE=SimpleNamespace(source_uri_key="uri"),
        HANDLED_MODEL_TYPES=frozenset(handled),
        extract_citations_from_selected=lambda items: (["safety.pdf"], [{"documentName": "safety.pdf"}]),
    )


def _run(app, question="質問"):
    return research_worker.run_research(
        app, question, {}, progress=lambda *args, **kwargs: None,
        deadline=research_worker.time.monotonic() + 60,
    )


def _plan(risk="low", domain="other"):
    return json.dumps({"kind": "procedure", "risk": risk, "domain": domain, "models": [], "searches": [
        {"query": "検索1", "purpose": "手順"}, {"query": "検索2", "purpose": "確認"},
    ]}, ensure_ascii=False)


def _evidence(eid, model_type, name=None, version=None):
    return {
        "id": eid, "uri": f"s3://b/{name or eid}.pdf", "text": "本文", "score": 0.9,
        "metadata": {"model_type": model_type, "x-amz-bedrock-kb-document-page-number": 3.0},
        "common": research_worker.is_common_model(model_type), "version": version,
    }


def test_high_risk_supported_conclusion_is_shown_under_escalation_with_status(monkeypatch):
    # G5: 裏付けの取れた結論は消さず「判断は確認先で行う」欄に「裏付けあり」で置く。未確認の結論は件数だけ。
    monkeypatch.delenv(research_worker.ESCALATION_CONTACTS_ENV, raising=False)
    outputs = iter([
        _plan(risk="high", domain="safety"),
        json.dumps({"claims": [
            {"text": "手順書の確認が必要です", "evidenceIds": ["E1"], "modelType": None, "section": "conclusion",
         "quote": "根拠となる本文の記述"},
            {"text": "作業できます", "evidenceIds": ["E1"], "modelType": None, "section": "conclusion",
         "quote": "根拠となる本文の記述"},
        ], "unknownPoints": []}, ensure_ascii=False),
        json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": ["C2"]}),
    ])
    result = _run(_fake_app(outputs, [_result("s3://bucket/safety.pdf", "手順の確認が必要です 根拠となる本文の記述")]),
                  "この状態で作業しても安全ですか？")

    content = result["content"]
    assert "■判断は確認先で行う" in content
    assert "手順書の確認が必要です（safety.pdf）［裏付けあり］" in content
    assert "裏付けを確認できていない結論の候補: 1 件" in content
    assert "作業できます" not in content
    assert "■結論" not in content
    assert "確認先（安全）: 未設定" in content
    assert result["research"]["unsupportedClaimCount"] == 1
    assert "作業できます" not in json.dumps(result["research"], ensure_ascii=False)


def test_rejected_claim_text_is_not_shown():
    # G4: 照合で否定された主張の本文は回答にも research にも残さない。
    outputs = iter([
        _plan(),
        json.dumps({"claims": [
            {"text": "値は10です", "evidenceIds": ["E1"], "modelType": "AXIEZ", "section": "conclusion",
         "quote": "根拠となる本文の記述"},
            {"text": "値は99です", "evidenceIds": ["E1"], "modelType": "AXIEZ", "section": "conclusion",
         "quote": "根拠となる本文の記述"},
        ], "unknownPoints": ["据付寸法"]}, ensure_ascii=False),
        json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": ["C2"]}),
    ])
    result = _run(_fake_app(outputs, [_result("s3://bucket/a.pdf", "値は10 根拠となる本文の記述")]))

    assert "値は10です" in result["content"]
    assert "値は99です" not in result["content"]
    assert "値は99です" not in json.dumps(result["research"], ensure_ascii=False)
    assert "裏付けを確認できなかった記述が 1 件" in result["content"]
    assert "- 据付寸法" in result["content"]


def test_verification_failure_hides_all_claim_text():
    # G4: 照合できないときは全主張の本文を出さず件数だけ。
    def outputs():
        yield _plan()
        yield json.dumps({"claims": [
            {"text": "値は10です", "evidenceIds": ["E1"], "modelType": None, "section": "conclusion",
         "quote": "根拠となる本文の記述"},
        ], "unknownPoints": []}, ensure_ascii=False)
        raise RuntimeError("check unavailable")

    result = _run(_fake_app(outputs(), [_result("s3://bucket/a.pdf", "値は10 根拠となる本文の記述")]))

    assert "値は10です" not in result["content"]
    assert "照合ができなかったため、1 件の記述を表示していません" in result["content"]
    assert result["research"]["verificationStatus"] == "unavailable"
    assert result["research"]["claims"] == []


def test_plan_failure_is_treated_as_high_risk():
    # G6
    plan = research_worker.normalize_plan({}, "質問", lambda value: value)
    assert plan["risk"] == "high"
    assert plan["domain"] == "other"
    assert research_worker.normalize_plan({"risk": "unknown"}, "質問", lambda value: value)["risk"] == "high"


def test_model_match_is_exact_not_substring():
    # G1: AXIEZ の主張は AXIEZ-LINKs の資料では裏付けられない。
    evidence = [_evidence("E1", "AXIEZ-LINKs"), _evidence("E2", ["AXIEZ(KE-WF・KE-HF)"]), _evidence("E3", "駅舎エレ")]
    claims = [
        {"text": "a", "evidenceIds": ["E1"], "modelType": "AXIEZ", "section": "model"},
        {"text": "b", "evidenceIds": ["E2"], "modelType": "AXIEZ", "section": "model"},
        {"text": "c", "evidenceIds": ["E1"], "modelType": "AXIEZ-LINKs", "section": "model"},
        {"text": "d", "evidenceIds": ["E2"], "modelType": "駅舎エレ", "section": "model"},
        {"text": "e", "evidenceIds": ["E1"], "modelType": "架空の機種", "section": "model"},
        {"text": "f", "evidenceIds": ["E2"], "modelType": "アクシーズ", "section": "model"},
        {"text": "g", "evidenceIds": ["E1", "E2"], "modelType": "AXIEZ", "section": "model"},
    ]

    valid, rejected = research_worker.validate_claims(claims, evidence)

    assert [claim["text"] for claim in valid] == ["b", "c", "f"]
    assert [claim["text"] for claim in rejected] == ["a", "d", "e", "g"]


def test_handled_model_values_are_known_models():
    evidence = [_evidence("E1", "メルシティ"), _evidence("E2", "斜行エレベーター")]
    claims = [{"text": "x", "evidenceIds": ["E2"], "modelType": "斜行エレベーター", "section": "model"}]

    assert research_worker.validate_claims(claims, evidence)[0] == []
    valid, _ = research_worker.validate_claims(claims, evidence, handled_models=("斜行エレベーター",))
    assert [claim["text"] for claim in valid] == ["x"]


def test_common_document_supports_model_claim_and_is_labelled():
    # G2: 共通資料は機種付きの主張を裏付けてよい。根拠一覧に「共通資料」と表示する。
    evidence = [_evidence("E1", ["*"], name="共通要領"), _evidence("E2", "AXIEZ", name="AXIEZ仕様")]
    claims = [{"text": "共通の値です", "evidenceIds": ["E1", "E2"], "modelType": "AXIEZ", "section": "model"}]

    valid, rejected = research_worker.validate_claims(claims, evidence)
    content = research_worker.format_research_answer(
        searches=2, evidence=evidence, claims=valid, unknown_points=[], unsupported=rejected,
        elapsed_seconds=1, risk="low",
    )

    assert [claim["text"] for claim in valid] == ["共通の値です"]
    assert "- 共通要領.pdf p.3（共通資料）" in content
    assert "- AXIEZ仕様.pdf p.3" in content.splitlines()


def test_unlabelled_claim_mixing_models_is_rejected():
    # G3
    evidence = [_evidence("E1", "AXIEZ"), _evidence("E2", "NEXCUBE"), _evidence("E3", "general")]
    claims = [
        {"text": "混在", "evidenceIds": ["E1", "E2"], "modelType": None, "section": "conclusion"},
        {"text": "単一", "evidenceIds": ["E1", "E3"], "modelType": None, "section": "conclusion"},
    ]

    valid, rejected = research_worker.validate_claims(claims, evidence)

    assert [claim["text"] for claim in valid] == ["単一"]
    assert [claim["text"] for claim in rejected] == ["混在"]


def test_evidence_records_hash_and_version_and_rejects_mixed_versions():
    # G7: 本文のハッシュと版を持つ。同じ資料名で版が違う根拠を 1 つの主張にまとめない。
    results = [
        {"score": 0.9, "content": {"text": "本文A"}, "metadata": {"uri": "s3://b/x.pdf", "rev": "2"}},
        {"score": 0.8, "content": {"text": "本文B"}, "metadata": {"uri": "s3://b/x.pdf"}},
    ]
    selected = research_worker.select_research_evidence(
        results, lambda item: item["content"]["text"], "uri", version_key="rev",
    )
    assert selected[0]["version"] == "2" and selected[1]["version"] is None
    assert selected[0]["textHash"] == research_worker.hashlib.sha256("本文A".encode("utf-8")).hexdigest()
    assert research_worker.select_research_evidence(
        results, lambda item: item["content"]["text"], "uri",
    )[0]["version"] is None

    evidence = [_evidence("E1", "*", name="x", version="1"), _evidence("E2", "*", name="x", version="2")]
    claims = [{"text": "v", "evidenceIds": ["E1", "E2"], "modelType": None, "section": "conclusion"}]
    assert research_worker.validate_claims(claims, evidence)[0] == []

    summary = research_worker.research_evidence_summary(evidence)
    assert summary[0] == {"id": "E1", "documentName": "x.pdf", "page": 3, "modelScope": "common",
                          "textHash": None, "version": "1"}


def test_escalation_contacts_from_config(monkeypatch):
    # G8
    assert research_worker.load_escalation_contacts("") == {}
    assert research_worker.load_escalation_contacts("not json") == {}
    assert research_worker.load_escalation_contacts('["x"]') == {}
    assert research_worker.load_escalation_contacts(
        json.dumps({"legal": " 法務\n担当 ", "unknown": "x", "safety": 1}, ensure_ascii=False)
    ) == {"legal": "法務 担当"}

    monkeypatch.setenv(research_worker.ESCALATION_CONTACTS_ENV, json.dumps({"legal": "法務担当"}, ensure_ascii=False))
    result = _run(_fake_app(iter([_plan(risk="high", domain="legal")]), []))
    assert "確認先（法令）: 法務担当" in result["content"]


def test_answer_shows_document_names_not_evidence_ids():
    # G9: 根拠ID は本文に出さず、資料名とページをコードで付ける。主張中の括弧書き ID は取り除く。
    evidence = [_evidence("E1", "AXIEZ", name="TI-1158"), _evidence("E2", "AXIEZ", name="TI-1158")]
    claims = [
        {"text": "値は10です（E1/E2）", "evidenceIds": ["E1", "E2"], "modelType": "AXIEZ", "section": "conclusion"},
        {"text": "異常コード(E12)を確認", "evidenceIds": ["E1"], "modelType": None, "section": "conclusion"},
    ]

    valid, rejected = research_worker.validate_claims(claims, evidence)
    content = research_worker.format_research_answer(
        searches=2, evidence=evidence, claims=valid, unknown_points=[], unsupported=rejected,
        elapsed_seconds=1, risk="low",
    )

    assert "- AXIEZ: 値は10です（TI-1158.pdf p.3）" in content
    assert "異常コード(E12)を確認（TI-1158.pdf p.3）" in content
    assert valid[0]["evidenceIds"] == ["E1", "E2"]
    assert re.search(r"\bE[12]\b", content) is None
    assert content.count("- TI-1158.pdf p.3") == 1


def test_common_model_value_in_claim_is_treated_as_no_model():
    # 実機確認（2026-11-12）で、モデルが共通資料の model_type「general」をそのまま書き、正しい主張が全件落ちた。
    evidence = [_evidence("E1", "general"), _evidence("E2", ["general"]), _evidence("E3", "AXIEZ")]
    claims = [
        {"text": "a", "evidenceIds": ["E1"], "modelType": "general", "section": "conclusion"},
        {"text": "b", "evidenceIds": ["E2", "E3"], "modelType": "*", "section": "conclusion"},
        {"text": "c", "evidenceIds": ["E1"], "modelType": "全エレ機種", "section": "conclusion"},
    ]

    valid, rejected = research_worker.validate_claims(claims, evidence)

    assert [claim["text"] for claim in valid] == ["a", "b", "c"]
    assert all(claim["modelType"] is None for claim in valid)
    assert rejected == []


# --- 段階 2'-a: 結果の契約（docs/api/rag-research.md R1〜R7） ---

def _claims_output(*claims, unknown=()):
    return json.dumps({"claims": [
        {"text": text, "evidenceIds": ["E1"], "modelType": None, "section": "conclusion", "quote": "根拠となる本文の記述"}
        for text in claims
    ], "unknownPoints": list(unknown)}, ensure_ascii=False)


def test_contract_answer_when_every_claim_is_supported():
    # R1・R2・R3・R6・R7
    outputs = iter([_plan(), _claims_output("値は10です", "値は20です"),
                    json.dumps({"supportedClaims": ["C1", "C2"], "unsupportedClaims": []})])
    research = _run(_fake_app(outputs, [_result("s3://bucket/a.pdf", "値は10と20 根拠となる本文の記述")]))["research"]

    assert research["contractVersion"] == 1
    assert research["responseType"] == "answer"
    assert [claim["support"] for claim in research["claims"]] == ["supported", "supported"]
    row = research["evidence"][0]
    assert row["sourceKind"] == "document" and row["round"] == "current"
    assert row["modelType"] == "AXIEZ" and row["modelScope"] == "specific"
    assert row["textHash"] and "text" not in row
    # R6: 1' の項目はそのまま
    assert research["evidenceCount"] == 1 and research["unsupportedClaimCount"] == 0
    assert research["flags"] == {"insufficientEvidence": False, "knowhowIncluded": False,
                                 "lawUnverified": False}


def test_contract_partial_when_some_claims_are_rejected_or_points_unknown():
    # R1
    outputs = iter([_plan(), _claims_output("値は10です", "値は99です", unknown=["据付寸法"]),
                    json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": ["C2"]})])
    research = _run(_fake_app(outputs, [_result("s3://bucket/a.pdf", "値は10 根拠となる本文の記述")]))["research"]

    assert research["responseType"] == "partial"
    assert [claim["claimId"] for claim in research["claims"]] == ["C1"]
    assert "値は99です" not in json.dumps(research, ensure_ascii=False)


def test_contract_not_found_without_evidence_and_when_verification_fails():
    # R1・R4・R7（根拠なしの経路）
    outputs = iter([_plan()])
    research = _run(_fake_app(outputs, []))["research"]
    assert research["contractVersion"] == 1
    assert research["responseType"] == "not_found"
    assert research["flags"]["insufficientEvidence"] is True

    def failing():
        yield _plan()
        yield _claims_output("値は10です")
        raise RuntimeError("check unavailable")

    research = _run(_fake_app(failing(), [_result("s3://bucket/a.pdf", "値は10 根拠となる本文の記述")]))["research"]
    assert research["responseType"] == "not_found"
    assert research["flags"]["insufficientEvidence"] is True
    assert research["verificationStatus"] == "unavailable"


def test_contract_marks_law_unverified_and_escalation(monkeypatch):
    # R4・R5
    monkeypatch.delenv(research_worker.ESCALATION_CONTACTS_ENV, raising=False)
    outputs = iter([_plan(risk="high", domain="legal"), _claims_output("届出が必要です"),
                    json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": []})])
    research = _run(_fake_app(outputs, [_result("s3://bucket/a.pdf", "届出が必要 根拠となる本文の記述")]))["research"]

    assert research["flags"]["lawUnverified"] is True
    assert research["escalation"] == {"required": True, "domain": "legal",
                                      "contact": None, "configured": False}

    monkeypatch.setenv(research_worker.ESCALATION_CONTACTS_ENV, json.dumps({"legal": "法務課"}))
    outputs = iter([_plan(risk="low", domain="legal"), _claims_output("届出が必要です"),
                    json.dumps({"supportedClaims": ["C1"], "unsupportedClaims": []})])
    research = _run(_fake_app(outputs, [_result("s3://bucket/a.pdf", "届出が必要 根拠となる本文の記述")]))["research"]
    assert research["escalation"] == {"required": False, "domain": "legal",
                                      "contact": "法務課", "configured": True}


def test_contract_knowhow_only_claim_is_reference_only():
    # R2・R3・R4: 統合後（2'-c）にノウハウの根拠が入ったときの扱いを先に固定する
    import research_contract

    evidence = [
        {"id": "E1", "metadata": {"model_type": "AXIEZ"}, "sourceKind": "knowhow"},
        {"id": "E2", "metadata": {"model_type": ["AXIEZ", "NEXCUBE"]}, "sourceKind": "document",
         "round": "previous"},
        {"id": "E3", "metadata": {}, "sourceKind": "unknown-kind", "round": "bogus"},
    ]
    summary = [{"id": "E1"}, {"id": "E2"}, {"id": "E3"}]
    contract = research_contract.build_contract(
        evidence=evidence, evidence_summary=summary,
        claims=[{"claimId": "C1", "evidenceIds": ["E1"]},
                {"claimId": "C2", "evidenceIds": ["E1", "E2"]}],
        unsupported_count=0, unknown_points=[], verification_status="complete",
        risk="low", domain="other", contacts={},
    )
    assert [row["support"] for row in contract["claimSupport"]] == ["reference_only", "supported"]
    assert contract["flags"]["knowhowIncluded"] is True
    assert contract["evidence"][1]["modelType"] == "AXIEZ,NEXCUBE"
    assert contract["evidence"][1]["round"] == "previous"
    assert (contract["evidence"][2]["sourceKind"], contract["evidence"][2]["round"]) == ("document", "current")
    assert contract["responseType"] == "answer"


def test_lambda_handler_propagates_generic_failure_without_original_context(monkeypatch, capsys):
    job_id = "11111111-1111-4111-8111-111111111111"
    secret = "secret-question-and-dynamodb-details"

    class FailingTable:
        def get_item(self, **kwargs):
            raise RuntimeError(secret)

    class FakeResource:
        def Table(self, _name):
            return FailingTable()

    monkeypatch.setenv("RESEARCH_JOBS_TABLE", "jobs")
    monkeypatch.setenv("CHATLOGS_TABLE", "chatlogs")
    monkeypatch.setattr(research_worker.boto3, "resource", lambda *_args, **_kwargs: FakeResource())
    monkeypatch.setattr(research_worker.boto3, "client", lambda *_args, **_kwargs: object())
    research_worker._LOG_CONTEXT["requestId"] = "previous-invocation-request"

    with pytest.raises(RuntimeError) as failure:
        research_worker.lambda_handler({"jobId": job_id}, SimpleNamespace(aws_request_id="lambda-request"))

    assert str(failure.value) == "Research worker failed"
    assert failure.value.__cause__ is None
    assert failure.value.__context__ is None
    output = capsys.readouterr().out
    assert '"event":"research_worker_unhandled"' in output
    assert '"errorType":"RuntimeError"' in output
    assert secret not in output
    assert "previous-invocation-request" not in output


def _worker_client_error(code, cancellation_reasons=None):
    response = {"Error": {"Code": code, "Message": "private request and question details"}}
    if cancellation_reasons is not None:
        response["CancellationReasons"] = cancellation_reasons
    return ClientError(response, "TransactWriteItems")


def test_claim_job_only_treats_confirmed_condition_failure_as_already_claimed(monkeypatch):
    condition_race = _worker_client_error("TransactionCanceledException", [
        {"Code": "ConditionalCheckFailed"}, {"Code": "None"},
    ])

    def fail_with(error):
        def invoke(*_args, **_kwargs):
            raise error
        return invoke

    monkeypatch.setattr(research_worker.job_store, "claim_research_job", fail_with(condition_race))
    assert research_worker._claim_job(object(), "jobs", {"userId": "u", "jobId": "j"}, "lease", None) is False

    active_lock_race = _worker_client_error("TransactionCanceledException", [
        {"Code": "None"}, {"Code": "ConditionalCheckFailed"},
    ])
    monkeypatch.setattr(research_worker.job_store, "claim_research_job", fail_with(active_lock_race))
    assert research_worker._claim_job(object(), "jobs", {"userId": "u", "jobId": "j"}, "lease", None) is False

    direct_condition_race = _worker_client_error("ConditionalCheckFailedException")
    monkeypatch.setattr(research_worker.job_store, "claim_research_job", fail_with(direct_condition_race))
    assert research_worker._claim_job(object(), "jobs", {"userId": "u", "jobId": "j"}, "lease", None) is False

    # TransactionConflict の取り消しは読み直して決める（下の lambda_handler のテスト）
    for error in (
        _worker_client_error("TransactionCanceledException"),
        _worker_client_error("TransactionConflictException"),
        _worker_client_error("ProvisionedThroughputExceededException"),
    ):
        monkeypatch.setattr(research_worker.job_store, "claim_research_job", fail_with(error))
        with pytest.raises(ClientError) as raised:
            research_worker._claim_job(object(), "jobs", {"userId": "u", "jobId": "j"}, "lease", None)
        assert raised.value is error


@pytest.mark.parametrize("failure_name, failure_args", [
    ("fail_queued_research_job", {"table_name": "jobs", "job": {"userId": "u", "jobId": "j"}, "error_code": "Internal"}),
    ("fail_running_research_job", {"table_name": "jobs", "job": {"userId": "u", "jobId": "j", "quotaDay": "2026-12-13"}, "lease_token": "lease", "error_code": "Internal"}),
])
def test_failure_markers_suppress_only_confirmed_condition_races(monkeypatch, capsys, failure_name, failure_args):
    condition_race = _worker_client_error("TransactionCanceledException", [
        {"Code": "ConditionalCheckFailed"}, {"Code": "None"},
    ])

    def fail_with(error):
        def invoke(*_args, **_kwargs):
            raise error
        return invoke

    monkeypatch.setattr(research_worker.job_store, failure_name, fail_with(condition_race))
    suppressor = getattr(research_worker, "_fail_queued" if "queued" in failure_name else "_fail_running")
    suppressor(object(), **failure_args)
    assert '"event":"research_' in capsys.readouterr().out

    for error in (
        _worker_client_error("TransactionCanceledException", [
            {"Code": "None"}, {"Code": "ConditionalCheckFailed"},
        ]),
        _worker_client_error("TransactionCanceledException", [{"Code": "TransactionConflict"}]),
        _worker_client_error("TransactionCanceledException"),
        _worker_client_error("ProvisionedThroughputExceededException"),
    ):
        monkeypatch.setattr(research_worker.job_store, failure_name, fail_with(error))
        with pytest.raises(ClientError) as raised:
            suppressor(object(), **failure_args)
        assert raised.value is error
        assert "_failure_race" not in capsys.readouterr().out


def test_lambda_handler_keeps_invalid_job_id_as_noop_and_clears_previous_log_context(monkeypatch, capsys):
    def unexpected_aws_call(*_args, **_kwargs):
        pytest.fail("invalid job IDs must not call AWS")

    monkeypatch.setattr(research_worker.boto3, "resource", unexpected_aws_call)
    monkeypatch.setattr(research_worker.boto3, "client", unexpected_aws_call)
    research_worker._LOG_CONTEXT["requestId"] = "previous-invocation-request"

    assert research_worker.lambda_handler({"jobId": "invalid"}, SimpleNamespace()) is None
    assert research_worker._LOG_CONTEXT == {}
    assert capsys.readouterr().out == ""


def test_lambda_handler_keeps_missing_job_as_processed_noop(monkeypatch, capsys):
    class EmptyTable:
        def get_item(self, **_kwargs):
            return {}

    class FakeResource:
        def Table(self, _name):
            return EmptyTable()

    monkeypatch.setenv("RESEARCH_JOBS_TABLE", "jobs")
    monkeypatch.setenv("CHATLOGS_TABLE", "chatlogs")
    monkeypatch.setattr(research_worker.boto3, "resource", lambda *_args, **_kwargs: FakeResource())
    monkeypatch.setattr(research_worker.boto3, "client", lambda *_args, **_kwargs: object())

    assert research_worker.lambda_handler(
        {"jobId": "11111111-1111-4111-8111-111111111111"}, SimpleNamespace()
    ) is None
    assert '"event":"research_job_missing"' in capsys.readouterr().out


def _claim_conflict_handler(monkeypatch, claim_errors, status_after_conflict):
    """claim の手前まで進む lambda_handler の試験台。claim は claim_errors を順に投げ、読み直しは status を返す。"""
    job_id = "11111111-1111-4111-8111-111111111111"
    job = {"jobId": job_id, "userId": "u", "sessionId": "s", "userMessageId": "m",
           "status": "queued", "dispatchDeadline": 4102444800}
    question = {"userId": "u", "role": "user", "content": "質問"}

    class FakeTable:
        def __init__(self, item):
            self.item = item

        def get_item(self, **_kwargs):
            return {"Item": dict(self.item)}

    class FakeResource:
        def Table(self, name):
            return FakeTable(job if name == "jobs" else question)

    class FakeClient:
        def __init__(self):
            self.reads = []
            self.sleeps = []

        def get_item(self, **kwargs):
            self.reads.append(kwargs)
            return {"Item": {"status": {"S": status_after_conflict}}}

    client = FakeClient()
    claims = []

    def claim(*_args, **_kwargs):
        claims.append(_kwargs)
        raise claim_errors[min(len(claims), len(claim_errors)) - 1]

    monkeypatch.setenv("RESEARCH_JOBS_TABLE", "jobs")
    monkeypatch.setenv("CHATLOGS_TABLE", "chatlogs")
    monkeypatch.setattr(research_worker.boto3, "resource", lambda *_args, **_kwargs: FakeResource())
    monkeypatch.setattr(research_worker.boto3, "client", lambda *_args, **_kwargs: client)
    monkeypatch.setattr(research_worker.job_store, "claim_research_job", claim)
    monkeypatch.setattr(research_worker.time, "sleep", client.sleeps.append)
    return job_id, client, claims


def test_claim_transaction_conflict_lost_to_another_worker_ends_quietly(monkeypatch, capsys):
    """同じジョブの重複起動で claim が TransactionConflict になっても、相手が claim 済みなら失敗にしない。"""
    conflict = _worker_client_error("TransactionCanceledException", [
        {"Code": "TransactionConflict"}, {"Code": "None"},
    ])
    job_id, client, claims = _claim_conflict_handler(monkeypatch, [conflict], "running")

    assert research_worker.lambda_handler({"jobId": job_id}, SimpleNamespace()) is None
    assert len(claims) == 1
    assert client.reads[0]["ConsistentRead"] is True
    assert client.reads[0]["Key"] == {"pk": {"S": f"JOB#{job_id}"}}
    output = capsys.readouterr().out
    assert '"event":"research_job_not_claimed"' in output
    assert "research_worker_unhandled" not in output
    assert "private request and question details" not in output


def test_claim_transaction_conflict_still_queued_after_retries_is_raised(monkeypatch, capsys):
    """読み直してもまだ queued で、やり直しても TransactionConflict なら、本当の異常として関数エラーにする。"""
    conflict = _worker_client_error("TransactionCanceledException", [
        {"Code": "TransactionConflict"}, {"Code": "None"},
    ])
    job_id, client, claims = _claim_conflict_handler(monkeypatch, [conflict], "queued")

    with pytest.raises(RuntimeError, match="Research worker failed"):
        research_worker.lambda_handler({"jobId": job_id}, SimpleNamespace())
    assert len(claims) == research_worker.CLAIM_CONFLICT_RETRIES + 1
    assert len(client.reads) == research_worker.CLAIM_CONFLICT_RETRIES + 1
    # やり直しの前の待ちは、回ごとに伸び、揺らぎを持つ（同時に取り消された相手と同じ時にやり直さない）
    base = research_worker.CLAIM_CONFLICT_WAIT_SECONDS
    assert len(client.sleeps) == research_worker.CLAIM_CONFLICT_RETRIES
    for index, waited in enumerate(client.sleeps):
        assert base * (index + 1) <= waited <= base * (index + 1) * 2
    output = capsys.readouterr().out
    assert '"event":"research_worker_unhandled"' in output
    assert "research_job_not_claimed" not in output


def test_claim_retry_does_not_start_a_job_whose_dispatch_deadline_passed_while_waiting(monkeypatch, capsys):
    """やり直しを待つ間に起動の期限を過ぎたら、古い時刻のまま claim せず、期限切れ（失敗と返金）にする。"""
    from datetime import datetime, timezone

    conflict = _worker_client_error("TransactionCanceledException", [
        {"Code": "TransactionConflict"}, {"Code": "None"},
    ])
    job_id, client, claims = _claim_conflict_handler(monkeypatch, [conflict], "queued")
    # 受け付けた時は期限（2100-01-01）の前、待った後は期限の後
    times = iter([datetime(2099, 12, 31, 23, 59, 59, tzinfo=timezone.utc)])
    after_deadline = datetime(2100, 1, 1, 0, 0, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(research_worker, "_now", lambda: next(times, after_deadline))
    failures = []
    monkeypatch.setattr(research_worker.job_store, "fail_queued_research_job",
                        lambda _client, **failure: failures.append(failure))

    assert research_worker.lambda_handler({"jobId": job_id}, SimpleNamespace()) is None
    assert len(claims) == 1  # 期限を過ぎた後は claim をやり直さない
    assert [failure["error_code"] for failure in failures] == ["DispatchTimeout"]
    output = capsys.readouterr().out
    assert '"event":"research_job_not_claimed"' in output
    assert "research_worker_unhandled" not in output


def test_claim_cancelled_by_throttling_is_raised_without_rereading(monkeypatch, capsys):
    """スロットリングを含む取り消しは、今までどおり読み直さずに関数エラーにする。"""
    throttled = _worker_client_error("TransactionCanceledException", [
        {"Code": "TransactionConflict"}, {"Code": "ThrottlingError"},
    ])
    job_id, client, claims = _claim_conflict_handler(monkeypatch, [throttled], "running")

    with pytest.raises(RuntimeError, match="Research worker failed"):
        research_worker.lambda_handler({"jobId": job_id}, SimpleNamespace())
    assert len(claims) == 1
    assert client.reads == []
    assert '"event":"research_worker_unhandled"' in capsys.readouterr().out
