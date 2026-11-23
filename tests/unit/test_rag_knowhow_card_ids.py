"""G10: 通常チャットの回答が使ったノウハウカードの ID（knowhowCardIds）を保存する契約テスト（合成データ）。

確かめること:
- 回答に渡したカードの knowledgeId だけを、assistant の行に残す（本文・引用全文は残さない）
- 不正な ID・重複・上限超過は落とす。user の行には付けない
- カードが無いときは項目自体を付けない（既存の行と同じ形のまま）
"""
import importlib.util
import os
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parents[2]
RAG_DIR = ROOT / "lambda" / "rag" / "rag-function"
os.environ.setdefault("CHATLOGS_TABLE", "chatlogs-test")
os.environ.setdefault("KB_SOURCE_BUCKET", "kb-source-bucket")
os.environ.setdefault("DOCUMENTS_BUCKET", "documents-test")


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, RAG_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_load("rag_telemetry_mod_card_ids", "telemetry.py")
with patch("boto3.client"), patch("boto3.resource"):
    rag = _load("rag_app_card_ids", "app.py")

SESSION = "11111111-2222-4333-8444-555555555555"
CARD = "KH-ALL-1D2G-PAD-REVERSED-324"


@pytest.fixture
def table(monkeypatch):
    fake = MagicMock()
    monkeypatch.setattr(rag, "chatlogs_table", fake)
    return fake


def _saved_item(table):
    return table.put_item.call_args.kwargs["Item"]


def _match(card_id, **extra):
    return {"knowledgeId": card_id, "cardVersion": 1, "title": "合成", "status": "published", **extra}


def test_assistant_row_keeps_only_the_card_ids_that_were_given(table):
    rag.save_message_to_dynamodb(session_id=SESSION, user_id="u", role="assistant", content="答え",
                                 response_type="pages", knowhow_card_ids=[CARD, "KH-OTHER-1"])
    assert _saved_item(table)["knowhowCardIds"] == [CARD, "KH-OTHER-1"]


def test_ids_are_validated_deduplicated_and_capped_at_twenty(table):
    given = ["bad id", "kh-lower-case", "https://example.invalid/KH-X.md", "", None, 7, CARD, CARD]
    given += [f"KH-SYN-{index:03d}" for index in range(30)]
    rag.save_message_to_dynamodb(session_id=SESSION, user_id="u", role="assistant", content="答え",
                                 response_type="pages", knowhow_card_ids=given)
    saved = _saved_item(table)["knowhowCardIds"]
    assert saved[0] == CARD
    assert len(saved) == 20
    assert len(set(saved)) == len(saved)
    assert all(card.startswith("KH-") for card in saved)


def test_user_rows_never_carry_card_ids(table):
    rag.save_message_to_dynamodb(session_id=SESSION, user_id="u", role="user", content="質問",
                                 knowhow_card_ids=[CARD])
    assert "knowhowCardIds" not in _saved_item(table)


def test_no_cards_means_no_field_at_all(table):
    rag.save_message_to_dynamodb(session_id=SESSION, user_id="u", role="assistant", content="答え",
                                 response_type="pages")
    assert "knowhowCardIds" not in _saved_item(table)
    rag.save_message_to_dynamodb(session_id=SESSION, user_id="u", role="assistant", content="答え",
                                 response_type="pages", knowhow_card_ids=[])
    assert "knowhowCardIds" not in _saved_item(table)


def test_ids_come_from_the_matches_handed_to_the_answer_model():
    payload = {"status": "matched", "indexVersion": "v1", "searchTerms": [],
               "matches": [_match(CARD), _match("KH-OTHER-1"), _match("bad id")]}
    assert rag.knowhow_card_ids_of(payload) == [CARD, "KH-OTHER-1"]


@pytest.mark.parametrize("payload", [None, {}, {"matches": []}, {"matches": None}])
def test_no_payload_or_no_matches_gives_no_ids(payload):
    assert rag.knowhow_card_ids_of(payload) == []


def test_matches_with_non_string_or_missing_ids_are_skipped():
    payload = {"matches": [{"title": "no id"}, {"knowledgeId": None}, {"knowledgeId": CARD}]}
    assert rag.knowhow_card_ids_of(payload) == [CARD]
