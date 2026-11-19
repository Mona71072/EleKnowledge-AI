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
