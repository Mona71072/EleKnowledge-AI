"""通常モードで生成に渡す断片の件数・1 資料あたりの件数・1 断片の字数（2026-11-13 C1 採用）。"""
import pytest


@pytest.fixture(scope="module")
def modules(rag_app, load_rag_module):
    return (
        rag_app,
        load_rag_module("rag_retrieval_limits", "retrieval_policy.py"),
        load_rag_module("rag_answer_limits", "answer_policy.py"),
    )


def _result(doc: int, chunk: int, score: float = 0.9, text: str = None):
    return {
        "score": score,
        "metadata": {
            "x-amz-bedrock-kb-source-uri": f"s3://b/doc{doc}.pdf",
            "x-amz-bedrock-kb-chunk-id": f"{doc}-{chunk}",
        },
        "content": {"text": text if text is not None else f"doc{doc} chunk{chunk}"},
    }


def test_defaults_are_c1_and_match_between_modules(modules):
    app, retrieval, _ = modules
    assert (app.RAG_NORMAL_SELECT_LIMIT, app.RAG_NORMAL_MAX_CHUNKS_PER_DOC, app.RAG_CHUNK_MAX_CHARS) == (20, 4, 3000)
    assert retrieval.RAG_NORMAL_SELECT_LIMIT == app.RAG_NORMAL_SELECT_LIMIT
    assert retrieval.RAG_NORMAL_MAX_CHUNKS_PER_DOC == app.RAG_NORMAL_MAX_CHUNKS_PER_DOC
    assert retrieval.RAG_CHUNK_MAX_CHARS == app.RAG_CHUNK_MAX_CHARS


def test_normal_selection_keeps_up_to_20_and_4_per_document(modules):
    app, retrieval, _ = modules
    # 6 資料 × 5 断片 = 30 候補。1 資料 4 件まで、合計 20 件まで残る。
    results = [_result(d, c, score=0.9 - d * 0.01 - c * 0.001) for d in range(6) for c in range(5)]
    for module in (app, retrieval):
        selected = module.select_retrieval_results(results, mode="normal")
        assert len(selected) == 20
        per_doc = {}
        for r in selected:
            uri = r["metadata"]["x-amz-bedrock-kb-source-uri"]
            per_doc[uri] = per_doc.get(uri, 0) + 1
        assert max(per_doc.values()) == 4
    assert app.select_retrieval_results(results, mode="normal") == retrieval.select_retrieval_results(results, mode="normal")


def test_reference_block_keeps_3000_chars_per_chunk(modules):
    app, _, answer = modules
    long_text = "あ" * 3500
    for module in (app, answer):
        block = module.build_references_block([_result(1, 1, text=long_text)])
        assert "あ" * 3000 in block
        assert "あ" * 3001 not in block
    short = [_result(1, 1, text="い" * 2900)]
    assert "い" * 2900 in app.build_references_block(short)
    assert app.build_references_block(short) == answer.build_references_block(short)


# --- 通常モードの参照本文の合計上限（RAG_NORMAL_REFERENCE_MAX_TOTAL_CHARS） ---

def _long_results(count: int, length: int):
    # 1 資料 1 断片にして、資料あたりの上限（4 件）に当たらないようにする
    return [_result(d, 0, score=0.9 - d * 0.001, text=chr(0x3042 + d % 20) * length) for d in range(count)]


def _supplied_chars(module, selected) -> int:
    return sum(len(line) for index, line in enumerate(module.build_references_block(selected).splitlines())
               if index % 3 == 1)


def test_total_cap_default_and_validation(modules):
    app, retrieval, _ = modules
    assert app.RAG_NORMAL_REFERENCE_MAX_TOTAL_CHARS == 20000
    assert retrieval.RAG_NORMAL_REFERENCE_MAX_TOTAL_CHARS == 20000


def test_total_cap_does_not_drop_usual_short_chunks(modules):
    app, retrieval, _ = modules
    results = _long_results(20, 300)  # 普段のチャンク長（約 300 字）× 20 件 = 6,000 字
    for module in (app, retrieval):
        selected = module.select_retrieval_results(results, mode="normal")
        assert len(selected) == 20
        assert all("_modelTextLimit" not in r for r in selected)


def test_total_cap_limits_3000_char_chunks_to_20000(modules):
    app, retrieval, answer = modules
    results = _long_results(20, 3000)  # 最悪 6 万字
    for module, builder in ((app, app), (retrieval, answer)):
        selected = module.select_retrieval_results(results, mode="normal")
        # 3,000 字 × 6 件 = 18,000、7 件目は残り 2,000 字に切り詰め、8 件目以降は外れる
        assert len(selected) == 7
        assert selected[6]["_modelTextLimit"] == 2000
        assert [r["metadata"] for r in selected] == [r["metadata"] for r in results[:7]]
        assert _supplied_chars(builder, selected) == 20000
        assert builder.build_references_block(selected).splitlines()[19].endswith("…")
    assert app.select_retrieval_results(results, mode="normal") == retrieval.select_retrieval_results(
        results, mode="normal")


def test_total_cap_does_not_change_spec_mode(modules):
    app, retrieval, _ = modules
    results = _long_results(30, 3000)
    for module in (app, retrieval):
        selected = module.select_retrieval_results(results, mode="spec")
        assert len(selected) == 30
        assert all("_modelTextLimit" not in r for r in selected)


def test_spec_request_is_normalized_to_normal_so_total_cap_applies(rag_app):
    # API の mode=spec は handler で normal に正規化される（UI の spec 選択は廃止済み）。
    # そのため字数の上限は spec 指定の要求にも掛かる。直接呼び出しの spec 分岐とは別経路。
    mode, _ = rag_app.normalize_mode_and_filters("spec", {})
    assert mode == "normal"
    selected = rag_app.select_retrieval_results(_long_results(20, 3000), mode=mode)
    assert sum(len(rag_app.reference_model_text(r)) for r in selected) == 20000


def test_total_cap_not_applied_to_law_selection(rag_app):
    results = _long_results(20, 3000)
    selected = rag_app.select_retrieval_results(results, mode="law")
    assert len(selected) == 20
    assert all("_modelTextLimit" not in r for r in selected)


def test_total_cap_smaller_than_one_chunk_still_passes_first_chunk(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, "RAG_NORMAL_REFERENCE_MAX_TOTAL_CHARS", 1000)
    selected = rag_app.select_retrieval_results(_long_results(5, 3000), mode="normal")
    assert len(selected) == 1
    text = rag_app.reference_model_text(selected[0])
    assert len(text) == 1000 and text.endswith("…")


def test_total_cap_does_not_mutate_original_results(rag_app):
    results = _long_results(20, 3000)
    selected = rag_app.select_retrieval_results(results, mode="normal")
    assert selected[-1] is not results[len(selected) - 1]
    assert all("_modelTextLimit" not in r and "_sourceResultId" not in r for r in results)


def test_total_cap_trace_matches_model_input(rag_app):
    import hashlib
    results = _long_results(20, 3000)
    selected = rag_app.select_retrieval_results(results, mode="normal")
    citations, documents = rag_app.extract_citations({"retrievalResults": results}, mode="normal")
    assert len(citations) == len(documents) == len(selected) == 7
    trace = rag_app.build_request_trace(event={}, mode="normal", response_type="pages", query="q",
                                        results=results, selected_results=selected)
    rows = trace["candidates"]
    assert [r["selected"] for r in rows] == [True] * 7 + [False] * 13
    assert {r["excludedBy"] for r in rows[7:]} == {"total_chars"}
    assert trace["gate"]["excludedCounts"]["total_chars"] == 13
    assert trace["gate"]["excludedCounts"]["limit"] == 0
    assert trace["gate"]["selectedCount"] == 7
    supplied = [line for index, line in enumerate(rag_app.build_references_block(selected).splitlines())
                if index % 3 == 1]
    assert len(supplied) == 7
    for row, text in zip(rows[:7], supplied):
        assert row["originalLength"] == len(text)
        assert row["modelInputSha256"] == hashlib.sha256(text.encode("utf-8")).hexdigest()
    assert rows[6]["originalLength"] == 2000


def test_total_cap_trace_keeps_limit_reason_for_count_cap(rag_app):
    results = _long_results(25, 300)  # 字数は足りるが件数上限 20 で外れる
    selected = rag_app.select_retrieval_results(results, mode="normal")
    trace = rag_app.build_request_trace(event={}, mode="normal", response_type="pages", query="q",
                                        results=results, selected_results=selected)
    assert trace["gate"]["excludedCounts"]["limit"] == 5
    assert trace["gate"]["excludedCounts"]["total_chars"] == 0
