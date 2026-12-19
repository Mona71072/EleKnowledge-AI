"""ノウハウ候補の規則は、候補を回答生成に渡すときだけ指示文へ入る（候補なしは develop と同じ指示文・版）。

確かめること:
- 候補なしの指示文と promptVersion は develop（origin/develop）と同じ値に固定される
- 候補ありのときだけ、通常・法令それぞれのノウハウ規則が指示文に入り、版が変わる
- 候補の判定（matches の有無）は build_claude_messages と指示文で同じ
"""
import pytest

# 候補なしの指示文の promptVersion。値が変わるのは、指示文を意図して変えたときだけにする。
# - law: #240 の時点（develop 00c9dd97）から変えていない
# - normal: 2026-11-23 に 41073f0d80bc → 1e9bd75a8491。規則 2 を「資料に触れるときは、参照の file= の名前を
#   一字も変えずに書き、page= があれば『名前 p.N』と書く」に変えた（本文の資料名を画面が番号の印とリンクに
#   変えるため。itai 環境で 2026-11-19 から使っている指示文）。ノウハウ候補の有無とは関係のない変更
DEVELOP_PROMPT_VERSION = {
    "normal": "1e9bd75a8491",
    "law": "46c9def51c58",
}
NORMAL_RULE_MARK = "7. ノウハウMarkdown候補は調査の手掛かり"
LAW_RULE_MARK = "8. ノウハウMarkdown候補は法令本文ではなく"
CARD = {"knowledgeId": "KH-SYN-001", "title": "合成", "usage": "navigation_only", "status": "published"}


@pytest.mark.parametrize("mode", ["normal", "law"])
def test_prompt_without_candidates_keeps_the_develop_version(rag_app, mode):
    prompt = rag_app.build_system_prompt(mode, False)
    assert rag_app.retrieval_trace_module.prompt_version(prompt) == DEVELOP_PROMPT_VERSION[mode]
    assert NORMAL_RULE_MARK not in prompt and LAW_RULE_MARK not in prompt


@pytest.mark.parametrize("mode", ["normal", "law"])
def test_prompt_with_candidates_adds_only_its_own_rule(rag_app, mode):
    without = rag_app.build_system_prompt(mode, False)
    with_rule = rag_app.build_system_prompt(mode, True)
    rule = NORMAL_RULE_MARK if mode == "normal" else LAW_RULE_MARK
    other = LAW_RULE_MARK if mode == "normal" else NORMAL_RULE_MARK
    assert rule in with_rule and other not in with_rule
    assert rag_app.retrieval_trace_module.prompt_version(with_rule) != DEVELOP_PROMPT_VERSION[mode]
    # 規則の行を外すと、候補なしの指示文とちょうど同じになる
    rule_line = next(line + "\n" for line in with_rule.split("\n") if line.startswith(rule))
    assert with_rule.replace(rule_line, "") == without


def test_normal_rule_is_the_last_rule_so_earlier_numbers_do_not_move(rag_app):
    prompt = rag_app.build_system_prompt("normal", True)
    numbered = [line.split(".", 1)[0] for line in prompt.split("\n") if line[:1].isdigit()]
    assert numbered == ["1", "2", "3", "4", "5", "6", "7"]


@pytest.mark.parametrize("results", [None, {}, {"matches": []}, {"matches": None}])
def test_no_matches_means_no_candidates(rag_app, results):
    assert rag_app.has_knowhow_candidates(results) is False


def test_matches_mean_candidates(rag_app):
    assert rag_app.has_knowhow_candidates({"matches": [CARD]}) is True


def test_candidate_rule_appears_in_the_messages_only_with_matches(rag_app):
    plain = rag_app.build_claude_messages("質問", [], knowhow_results=None)
    empty = rag_app.build_claude_messages("質問", [], knowhow_results={"matches": []})
    with_card = rag_app.build_claude_messages("質問", [], knowhow_results={"matches": [CARD]})
    assert "未承認のノウハウMarkdown候補" not in str(plain)
    assert "未承認のノウハウMarkdown候補" not in str(empty)
    assert "未承認のノウハウMarkdown候補" in str(with_card)


def test_generation_uses_the_no_candidate_prompt_and_version(rag_app, monkeypatch):
    seen = {}

    def fake_invoke(_client, _model, system, _messages, **_kwargs):
        seen["system"] = system
        return "回答", {}, "end_turn"

    monkeypatch.setattr(rag_app, "invoke_generation", fake_invoke)
    _text, meta = rag_app.generate_response_with_claude(
        "質問", {"retrievalResults": [], "_knowhow": {"status": "not_found", "matches": []}},
        return_meta=True,
    )
    assert meta["promptVersion"] == DEVELOP_PROMPT_VERSION["normal"]
    assert NORMAL_RULE_MARK not in seen["system"]
