"""じっくり調べるの検索対象: 法令とノウハウ（docs/api/rag-research.md C1・C3・C4・C9）。

技術資料の検索は research_worker が従来どおり行う。ここでは法令 KB とノウハウの読み取りを、
通常の法令モード・先輩チャットと同じ部品（app.py が公開する関数）で呼び、根拠の形にそろえる。
根拠は機種を持たない（法令）か、他機種専用を除いてある（ノウハウ）ので、機種の照合では共通資料と同じに扱う。
"""

import hashlib
import os
import time
from itertools import zip_longest

MAX_LAW_EVIDENCE = 6
MAX_KNOWHOW_EVIDENCE = 6
MAX_LAW_SEARCHES = 2
MAX_KNOWHOW_SEARCHES = 2
KNOWHOW_CANDIDATES_PER_QUERY = 8
MAX_TEXT_CHARS = 2000


def _hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def law_available(app) -> bool:
    try:
        return bool(app.law_rag_is_enabled(app.ENVIRONMENT, app.LAW_RAG_ENABLED, app.LAW_KNOWLEDGE_BASE_ID))
    except AttributeError:
        return False


def knowhow_available(app) -> bool:
    return bool(
        getattr(app, "KNOWHOW_ENABLED", False) and getattr(app, "KNOWHOW_INDEX_BUCKET", "")
        and getattr(app, "KNOWHOW_INDEX_KEY", "")
    )


def law_label(law: dict) -> str:
    provision = law.get("provisionReference") or law.get("provisionType") or ""
    return " ".join(value for value in (law.get("lawTitle") or law.get("lawNumber") or "法令", provision) if value)


def knowhow_label(card: dict) -> str:
    return f"ノウハウ『{card.get('title') or card.get('knowledgeId')}』"


def _search_record(source, query, purpose, round_name, trace, failed=False, ms=0):
    return {
        "round": round_name, "source": source, "query": query, "purpose": purpose,
        "returned": (trace or {}).get("returned"), "afterPostFilter": (trace or {}).get("afterPostFilter"),
        "latencyMs": (trace or {}).get("latencyMs", ms), "failed": failed,
    }


def search_law(app, queries, *, deadline, round_name="initial"):
    """法令の根拠（最大 6 件）と検索の記録を返す。根拠の `_raw` は出典の組み立てにだけ使う（保存しない）。"""
    lists, records = [], []
    for query in queries[:MAX_LAW_SEARCHES]:
        if time.monotonic() >= deadline:
            break
        started = time.perf_counter()
        try:
            normalized = app.normalize_query_text(query) or query
            response = app.query_law_knowledge_base(normalized)
            lists.append(response.get("retrievalResults", []) or [])
            records.append(_search_record("law", query, "法令の根拠を確認", round_name, response.get("_traceSearch")))
        except Exception as error:  # noqa: BLE001 - 法令の検索 1 本の失敗で調査を止めない
            print(f"[research] law_search_failed error_type={type(error).__name__}")
            records.append(_search_record("law", query, "法令の根拠を確認", round_name, None, failed=True,
                                          ms=int((time.perf_counter() - started) * 1000)))
    if not lists:
        return [], records
    merged = app.merge_retrieval_results(*lists)
    selected = app.select_retrieval_results(merged, mode="law")
    prepared = app.prepare_law_references(selected, request_deadline=deadline)
    evidence, seen = [], set()
    for result in prepared:
        _citations, documents = app.extract_law_citations([result])
        if not documents:  # e-Gov の出典 URL が確かめられない条文は根拠にしない
            continue
        law = documents[0]["lawCitation"]
        text = (result.get("_lawReferenceText") or app.chunk_text(result) or "").strip()
        if not text or (law["sourceUrl"], text) in seen:
            continue
        seen.add((law["sourceUrl"], text))
        evidence.append({
            "uri": law["sourceUrl"], "text": text[:MAX_TEXT_CHARS], "score": float(result.get("score") or 0),
            "metadata": {}, "sourceKind": "law", "law": law, "label": law_label(law),
            "textHash": _hash(text), "version": str(law.get("effectiveDate") or "")[:100] or None,
            "common": True, "_raw": result,
        })
        if len(evidence) == MAX_LAW_EVIDENCE:
            break
    return evidence, records


def search_knowhow(app, queries, model_type, *, deadline, round_name="initial"):
    """ノウハウの根拠（最大 6 枚）・検索の記録・技術資料の検索に足すヒント（F5）を返す。
    公開版の照合を通らないカード・他機種専用のカードは除く。"""
    records = []
    try:
        index = app.load_index(bucket=app.KNOWHOW_INDEX_BUCKET, key=app.KNOWHOW_INDEX_KEY)
    except Exception as error:  # noqa: BLE001
        print(f"[research] knowhow_index_unavailable error_type={type(error).__name__}")
        return [], [_search_record("knowhow", query, "ノウハウを確認", round_name, None, failed=True)
                    for query in queries[:1]], []
    managed = os.environ.get("KNOWHOW_BACKEND", "local").strip() != "local"
    ranked = []
    for query in queries[:MAX_KNOWHOW_SEARCHES]:
        if time.monotonic() >= deadline:
            break
        started = time.perf_counter()
        try:
            if managed:
                result = app.retrieve_cards(index, query, model_type=model_type, claim_search=lambda: True,
                                            max_matches=KNOWHOW_CANDIDATES_PER_QUERY)
            else:
                result = app.search_index(index, query, model_type=model_type,
                                          max_matches=KNOWHOW_CANDIDATES_PER_QUERY)
            matches = app.confirm_published(result["matches"])
            ranked.append(matches)
            records.append({**_search_record("knowhow", query, "ノウハウを確認", round_name, None,
                                             ms=int((time.perf_counter() - started) * 1000)),
                            "returned": len(result["matches"]), "afterPostFilter": len(matches)})
        except Exception as error:  # noqa: BLE001 - ノウハウなしで調査を続ける
            print(f"[research] knowhow_search_failed error_type={type(error).__name__}")
            records.append(_search_record("knowhow", query, "ノウハウを確認", round_name, None, failed=True,
                                          ms=int((time.perf_counter() - started) * 1000)))
    evidence, seen, cards = [], set(), []
    for rank in zip_longest(*ranked):
        for card in rank:
            if not card or card.get("knowledgeId") in seen or card.get("modelFit") == "other_product":
                continue
            seen.add(card["knowledgeId"])
            body = (card.get("body") or "").strip()
            if not body:
                continue
            cards.append(card)
            info = {"knowledgeId": card["knowledgeId"], "cardVersion": card.get("cardVersion"),
                    "title": card.get("title"), "status": card.get("status"),
                    "modelFit": card.get("modelFit") or "unknown"}
            evidence.append({
                "uri": f"knowhow://{card['knowledgeId']}", "text": body[:MAX_TEXT_CHARS],
                "score": float(card.get("score") or 0), "metadata": {}, "sourceKind": "knowhow",
                "knowhow": info, "label": knowhow_label(info), "textHash": _hash(body),
                "version": str(card.get("cardVersion")) if card.get("cardVersion") is not None else None,
                "common": True,
            })
            if len(evidence) == MAX_KNOWHOW_EVIDENCE:
                return evidence, records, _hints(app, cards)
    return evidence, records, _hints(app, cards)


def _hints(app, cards):
    """F5: 選んだカードが参照する資料番号・ファイル名（技術資料の検索語に足す）。"""
    try:
        return list(app.derive_kb_hints(cards))[:8] if cards else []
    except Exception as error:  # noqa: BLE001 - ヒントなしで続ける
        print(f"[research] knowhow_hints_failed error_type={type(error).__name__}")
        return []


def law_source_documents(app, evidence):
    """法令の根拠を画面の参考資料（lawCitation 付き）にする。"""
    raws = [item["_raw"] for item in evidence if item.get("sourceKind") == "law" and item.get("_raw")]
    if not raws:
        return [], []
    return app.extract_law_citations(raws)
