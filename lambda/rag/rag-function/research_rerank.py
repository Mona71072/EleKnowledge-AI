"""じっくり調べるのリランク（docs/api/rag-research.md B1〜B5）。

通常モードの `rerank_retrieval_results` は検索 1 回ごとにその検索語でリランクする。じっくりは
全検索の候補を合わせてから、元の質問に対して 1 回だけリランクする（Amazon Rerank は 100 件で 1 クエリ）。
失敗・時間切れは KB スコア順のまま続ける。ログに質問・本文は出さない。
"""

import os
import time

MODEL_ARN_ENV = "RESEARCH_RERANK_MODEL_ARN"
MAX_CANDIDATES = 100
CONNECT_TIMEOUT_SECONDS = 2
READ_TIMEOUT_SECONDS = 10
MIN_REMAINING_SECONDS = 60
RANK_KEY = "rerankScore"

_client = {"value": None}


def model_arn() -> str:
    return os.environ.get(MODEL_ARN_ENV, "").strip()


def _default_client(region):
    if _client["value"] is None:
        import boto3
        from botocore.config import Config
        _client["value"] = boto3.client(
            "bedrock-agent-runtime", region_name=region,
            config=Config(connect_timeout=CONNECT_TIMEOUT_SECONDS, read_timeout=READ_TIMEOUT_SECONDS,
                          retries={"total_max_attempts": 1}),
        )
    return _client["value"]


def rerank(results, question, *, chunk_text, deadline, arn=None, client=None, region=None):
    """候補に `rerankScore` を付けた写しと、トレース用の結果を返す。元の並びと KB スコアは変えない。"""
    arn = model_arn() if arn is None else arn
    started = time.perf_counter()
    trace = {"enabled": bool(arn), "modelId": arn or None, "status": "skipped", "reason": None,
             "candidates": 0, "callCount": 0, "latencyMs": 0}

    def finish(status, reason=None):
        trace.update(status=status, reason=reason, latencyMs=int((time.perf_counter() - started) * 1000))
        return trace

    rows = [dict(result) for result in results or []]
    if not arn:
        return rows, finish("skipped", "disabled")
    order = sorted(range(len(rows)), key=lambda index: rows[index].get("score", 0) or 0, reverse=True)
    picked = []
    for index in order:
        text = (chunk_text(rows[index]) or "").strip()
        if text:
            picked.append((index, text))
        if len(picked) == MAX_CANDIDATES:
            break
    trace["candidates"] = len(picked)
    if not picked:
        return rows, finish("skipped", "no_candidates")
    if deadline is not None and deadline - time.monotonic() < MIN_REMAINING_SECONDS:
        return rows, finish("skipped", "deadline")
    try:
        trace["callCount"] = 1
        response = (client or _default_client(region or os.environ.get("AWS_REGION", "ap-northeast-1"))).rerank(
            queries=[{"type": "TEXT", "textQuery": {"text": question[:1000]}}],
            sources=[{"type": "INLINE", "inlineDocumentSource": {"type": "TEXT", "textDocument": {"text": text}}}
                     for _, text in picked],
            rerankingConfiguration={
                "type": "BEDROCK_RERANKING_MODEL",
                "bedrockRerankingConfiguration": {
                    "modelConfiguration": {"modelArn": arn},
                    "numberOfResults": len(picked),
                },
            },
        )
    except Exception as error:  # noqa: BLE001 - リランクは任意。KB スコア順で続ける
        print(f"[research] rerank_fallback error_type={type(error).__name__}")
        return [dict(result) for result in results or []], finish("fallback", type(error).__name__)
    applied = 0
    for item in (response or {}).get("results") or []:
        position, score = item.get("index"), item.get("relevanceScore")
        if isinstance(position, int) and 0 <= position < len(picked) and isinstance(score, (int, float)):
            rows[picked[position][0]][RANK_KEY] = float(score)
            applied += 1
    return rows, finish("applied" if applied else "fallback", None if applied else "empty_response")


def rank_order(result):
    """B3: リランクの値があればその順（付かなかった候補は後ろ）、なければ KB スコア順。"""
    value = result.get(RANK_KEY)
    if value is None:
        return (False, result.get("score", 0) or 0)
    return (True, value)
