"""通常モードの出典を API の引用（search_result）で付ける経路（GENERATION_CITATIONS=on）のテスト。

- citation_rendering.py: 応答のブロック列 → 出典表記つきの本文（純粋関数）
- app.py: 要求の組み立て・切り替え・従来の経路へのやり直し・応答と保存
画面の numberCitedNames（frontend/src/lib/citation-links.mjs）が読める形「（A p.2、B p.4）」であることも確かめる。
"""
import base64
import hashlib
import json
import re
from types import SimpleNamespace

import pytest

# numberCitedNames が出典として読む形（全角括弧・全角読点・半角 p.）。ページなしの資料名も許す
MARKER_RE = re.compile(r'（[^（）]+?(?: p\.\d+)?(?:、[^（）]+?(?: p\.\d+)?)*）')
PAGED_MARKER_RE = re.compile(r'（[^（）]+ p\.\d+(?:、[^（）]+ p\.\d+)*）')
# develop の通常モードの指示文の版（tests/unit/test_knowhow_prompt_version.py と同じ値）
LEGACY_NORMAL_PROMPT_VERSION = '1e9bd75a8491'

SOURCES = [
    {'documentName': 'AAA-01.pdf', 'pageNumber': 2, 'sourceUri': 's3://kb/docs/AAA-01.pdf'},
    {'documentName': 'BBB-02.pdf', 'pageNumber': 8, 'sourceUri': 's3://kb/docs/BBB-02.pdf'},
    {'documentName': 'CCC-03.pdf', 'pageNumber': None, 'sourceUri': 's3://kb/docs/CCC-03.pdf'},
]


@pytest.fixture(autouse=True)
def generation_client_is_mock(rag_app, monkeypatch):
    """生成は従来の経路も API の引用の経路も invoke_generation_within_deadline が作るクライアント
    （_sync_generation_client）で呼ぶ。テストでは差し替えた bedrock_runtime を返す。"""
    monkeypatch.setattr(rag_app, '_sync_generation_client', lambda read_timeout: rag_app.bedrock_runtime)


@pytest.fixture(scope='module')
def cr(load_rag_module):
    return load_rag_module('citation_rendering_under_test', 'citation_rendering.py')


def _cited(text, *indexes):
    return {'text': text, 'citations': [{'result_index': i, 'start': 0, 'end': 1} for i in indexes]}


def _plain(text):
    return {'text': text, 'citations': []}


def _render(cr, *blocks):
    return cr.render_cited_answer(list(blocks), SOURCES)


# --- 応答の形を共通の形に直す ---

def test_blocks_from_converse_reads_search_result_locations_and_drops_cited_text(cr):
    content = [
        {'reasoningContent': {'reasoningText': {'text': 'hidden'}}},
        {'text': '- '},
        {'citationsContent': {
            'content': [{'text': '着工前に書類を確認する。'}],
            'citations': [{
                'title': 'AAA-01.pdf p.2', 'source': 's3://kb/docs/AAA-01.pdf#page=2',
                'sourceContent': [{'text': '原文そのもの'}],
                'location': {'searchResultLocation': {'searchResultIndex': 0, 'start': 1, 'end': 2}},
            }],
        }},
    ]
    blocks = cr.blocks_from_converse(content)
    assert blocks == [
        {'text': '- ', 'citations': []},
        {'text': '着工前に書類を確認する。',
         'citations': [{'result_index': 0, 'start': 1, 'end': 2}]},
    ]
    assert '原文そのもの' not in json.dumps(blocks, ensure_ascii=False)


def test_blocks_from_invoke_reads_search_result_location_only(cr):
    content = [
        {'type': 'thinking', 'thinking': 'x'},
        {'type': 'text', 'text': '前置き'},
        {'type': 'text', 'text': '看板を掲示する。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 1, 'start_block_index': 0,
             'end_block_index': 1, 'source': 's', 'title': 't', 'cited_text': '原文そのもの'},
            {'type': 'char_location', 'document_index': 0, 'cited_text': '別の原文'},
        ]},
    ]
    blocks = cr.blocks_from_invoke(content)
    assert blocks == [
        {'text': '前置き', 'citations': []},
        {'text': '看板を掲示する。', 'citations': [
            {'result_index': 1, 'start': 0, 'end': 1},
            {'result_index': None, 'start': None, 'end': None},
        ]},
    ]
    assert '原文' not in json.dumps(blocks, ensure_ascii=False)


@pytest.mark.parametrize('content', [None, 'text', [1], [{'citationsContent': 'x'}]])
def test_unexpected_converse_shape_raises(cr, content):
    with pytest.raises(cr.CitationResponseError):
        cr.blocks_from_converse(content)


@pytest.mark.parametrize('content', [None, [1], [{'type': 'text', 'text': 'a', 'citations': 'x'}]])
def test_unexpected_invoke_shape_raises(cr, content):
    with pytest.raises(cr.CitationResponseError):
        cr.blocks_from_invoke(content)


def test_converse_and_invoke_shapes_render_the_same(cr):
    converse = cr.blocks_from_converse([
        {'citationsContent': {'content': [{'text': '確認する。'}], 'citations': [
            {'location': {'searchResultLocation': {'searchResultIndex': 0, 'start': 0, 'end': 1}}}]}},
    ])
    invoke = cr.blocks_from_invoke([
        {'type': 'text', 'text': '確認する。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 0,
             'start_block_index': 0, 'end_block_index': 1}]},
    ])
    assert cr.render_cited_answer(converse, SOURCES) == cr.render_cited_answer(invoke, SOURCES)
    assert cr.render_cited_answer(converse, SOURCES)['text'] == '確認する（AAA-01.pdf p.2）。'


# --- 出典表記の位置と形 ---

def test_single_source_goes_before_full_stop(cr):
    result = _render(cr, _cited('着工前に書類を確認する。', 0))
    assert result['text'] == '着工前に書類を確認する（AAA-01.pdf p.2）。'
    assert PAGED_MARKER_RE.search(result['text'])
    assert result['citedSpans'] == 1 and result['droppedCitations'] == 0
    assert result['references'] == [{'documentName': 'AAA-01.pdf', 'pageNumber': 2,
                                      'sourceUri': 's3://kb/docs/AAA-01.pdf', 'citedCount': 1}]


def test_multiple_sources_joined_with_ideographic_comma(cr):
    result = _render(cr, _cited('看板と書類を確認する', 1, 0))
    assert result['text'] == '看板と書類を確認する（BBB-02.pdf p.8、AAA-01.pdf p.2）'
    assert PAGED_MARKER_RE.fullmatch(result['text'][len('看板と書類を確認する'):])


def test_same_document_and_page_is_listed_once(cr):
    sources = SOURCES + [dict(SOURCES[0])]
    result = cr.render_cited_answer([_cited('確認する', 0, 3)], sources)
    assert result['text'] == '確認する（AAA-01.pdf p.2）'
    assert result['references'][0]['citedCount'] == 1


def test_page_less_source_has_name_only(cr):
    result = _render(cr, _cited('トラスの水平度を確認する。', 2))
    assert result['text'] == 'トラスの水平度を確認する（CCC-03.pdf）。'
    assert 'pageNumber' in result['references'][0] and result['references'][0]['pageNumber'] is None


def test_trailing_newline_and_spaces_are_kept_after_marker(cr):
    result = _render(cr, _cited('書類を確認する\n\n', 0), _plain('次の段落'))
    assert result['text'] == '書類を確認する（AAA-01.pdf p.2）\n\n次の段落'
    result = _render(cr, _cited('書類を確認する。  ', 0), _plain('続き'))
    assert result['text'] == '書類を確認する（AAA-01.pdf p.2）。  続き'


def test_consecutive_same_source_without_newline_marks_last_only(cr):
    # 間に引用の無い文（また、）をはさむときはまとめない（2026-12-01 Codex の指摘への対応で期待値を変更）
    result = _render(cr, _cited('書類を確認する。', 0), _plain('また、'), _cited('予定日も確認する。', 0))
    assert result['text'] == '書類を確認する（AAA-01.pdf p.2）。また、予定日も確認する（AAA-01.pdf p.2）。'
    assert result['citedSpans'] == 2
    assert result['references'][0]['citedCount'] == 2


def test_consecutive_same_source_with_newline_marks_each(cr):
    result = _render(cr, _cited('- 書類を確認する\n', 0), _cited('- 予定日も確認する\n', 0))
    assert result['text'] == '- 書類を確認する（AAA-01.pdf p.2）\n- 予定日も確認する（AAA-01.pdf p.2）\n'


def test_consecutive_different_sources_mark_each(cr):
    result = _render(cr, _cited('書類を確認する。', 0), _cited('看板を掲示する。', 1))
    assert result['text'] == '書類を確認する（AAA-01.pdf p.2）。看板を掲示する（BBB-02.pdf p.8）。'


def test_bullet_list_items(cr):
    result = _render(cr, _plain('- 資料から分かること:\n  - '), _cited('書類を確認する', 0),
                     _plain('\n  - '), _cited('看板を掲示する', 1), _plain('\n'))
    assert result['text'] == ('- 資料から分かること:\n  - 書類を確認する（AAA-01.pdf p.2）\n'
                              '  - 看板を掲示する（BBB-02.pdf p.8）\n')


def test_heading_marker_goes_to_end_of_heading_line(cr):
    result = _render(cr, _plain('## '), _cited('着工前の確認', 0), _plain(' 事項\n本文'))
    assert result['text'] == '## 着工前の確認 事項（AAA-01.pdf p.2）\n本文'


def test_table_cell_and_separator_row(cr):
    result = _render(cr, _plain('| 項目 | 内容 |\n|---|---|\n| 書類 | '), _cited('提出状況を確認 |', 0),
                     _plain('\n'))
    assert result['text'] == '| 項目 | 内容 |\n|---|---|\n| 書類 | 提出状況を確認（AAA-01.pdf p.2） |\n'
    # 区切り行で終わる区間は、見出しの行の最後のセルに置く（区切り行・表の外には置かない）
    result = _render(cr, _cited('| 項目 | 内容 |\n|---|---|\n', 0), _plain('| a | b |\n'))
    assert result['text'] == '| 項目 | 内容（AAA-01.pdf p.2） |\n|---|---|\n| a | b |\n'


def test_bold_span_marker_goes_after_closing_bold(cr):
    # 区間が太字の途中で終わる → 閉じの ** の後ろ（「）**は」だと CommonMark の太字が閉じない）
    result = _render(cr, _plain('**'), _cited('提出書類', 0), _plain('**は職制の承認を得る。'))
    assert result['text'] == '**提出書類**（AAA-01.pdf p.2）は職制の承認を得る。'
    # 区間の末尾が太字の開きの ** → その前に置く
    result = _render(cr, _cited('書類を確認する。**', 0), _plain('注意**: 期限あり'))
    assert result['text'] == '書類を確認する（AAA-01.pdf p.2）。**注意**: 期限あり'
    # 太字が区間の中で閉じている → 通常どおり
    result = _render(cr, _cited('**書類**を確認する。', 0))
    assert result['text'] == '**書類**を確認する（AAA-01.pdf p.2）。'


def test_inline_code_link_and_fence_are_not_split(cr):
    result = _render(cr, _cited('設定値は `ABC', 0), _plain('-1` とする'))
    assert result['text'] == '設定値は `ABC-1`（AAA-01.pdf p.2） とする'
    result = _render(cr, _cited('詳細は[手順', 0), _plain('](https://example.com/x)を見る'))
    assert result['text'] == '詳細は[手順](https://example.com/x)（AAA-01.pdf p.2）を見る'
    result = _render(cr, _plain('手順:\n```\n'), _cited('step1\n', 0), _plain('```\n'))
    assert result['text'] == '手順:（AAA-01.pdf p.2）\n```\nstep1\n```\n'


def test_out_of_range_and_non_search_citations_are_dropped(cr):
    result = cr.render_cited_answer([
        {'text': '書類を確認する。', 'citations': [
            {'result_index': 9, 'start': 0, 'end': 1},
            {'result_index': None, 'start': None, 'end': None},
            {'result_index': -1, 'start': 0, 'end': 1},
        ]},
    ], SOURCES)
    assert result['text'] == '書類を確認する。'
    assert result['droppedCitations'] == 3 and result['citedSpans'] == 0
    assert result['references'] == []


def test_no_citations_returns_text_unchanged(cr):
    result = _render(cr, _plain('資料からは確認できません。'))
    assert result == {'text': '資料からは確認できません。', 'references': [],
                      'citedSpans': 0, 'droppedCitations': 0}


def test_rendered_markers_match_number_cited_names_shape(cr):
    result = _render(cr, _plain('- 資料から分かること:\n  - '), _cited('書類を確認する。', 0, 1),
                     _plain('\n  - '), _cited('水平度を確認する。', 2), _plain('\n'))
    markers = re.findall(r'（[^（）]*）', result['text'])
    assert markers == ['（AAA-01.pdf p.2、BBB-02.pdf p.8）', '（CCC-03.pdf）']
    assert all(MARKER_RE.fullmatch(marker) for marker in markers)
    assert PAGED_MARKER_RE.fullmatch(markers[0])


# --- 要求の組み立て（app.py） ---

def _kb(uri='s3://kb/docs/AAA-01.pdf', text='本文', page=None, score=0.8, **metadata):
    meta = {'x-amz-bedrock-kb-source-uri': uri, 'x-amz-bedrock-kb-chunk-id': uri + str(page), **metadata}
    if page is not None:
        meta['x-amz-bedrock-kb-document-page-number'] = float(page)
    return {'score': score, 'content': {'text': text}, 'metadata': meta}


def _image(uri='s3://kb/docs/DDD-04.pdf', page=3):
    return {'score': 0.8,
            'content': {'type': 'IMAGE',
                        'byteContent': 'data:image/png;base64,' + base64.b64encode(b'png').decode()},
            'metadata': {'x-amz-bedrock-kb-source-uri': uri,
                         'x-amz-bedrock-kb-document-page-number': float(page)}}


def test_split_text_concatenates_back_to_original(rag_app):
    text = ('第一段落の文。続きの文。\n\n第二段落。' + 'あ' * 350 + '。次の文。\n改行の後。\n\n  \n最後')
    pieces = rag_app.split_text_for_citations(text)
    assert ''.join(pieces) == text
    assert len(pieces) >= 3
    assert all(piece.strip() for piece in pieces)
    assert rag_app.split_text_for_citations('短い') == ['短い']
    assert rag_app.split_text_for_citations('') == []


def test_search_result_block_title_source_and_attributes(rag_app):
    block, document = rag_app.build_search_result_block(_kb(
        text='着工前に確認する。\n\n看板を掲示する。', page=2,
        category='C資料', model_type=['AXIEZ', 'NEXCUBE']))
    assert block['type'] == 'search_result'
    assert block['title'] == 'AAA-01.pdf p.2'
    assert block['source'] == 's3://kb/docs/AAA-01.pdf#page=2'
    assert block['citations'] == {'enabled': True}
    texts = [part['text'] for part in block['content']]
    assert texts[0] == '[資料の属性] category=C資料 model_type=AXIEZ,NEXCUBE\n'
    assert ''.join(texts[1:]) == '着工前に確認する。\n\n看板を掲示する。'
    assert all(part['type'] == 'text' for part in block['content'])
    assert document == {'documentName': 'AAA-01.pdf', 'pageNumber': 2,
                        'sourceUri': 's3://kb/docs/AAA-01.pdf'}


def test_search_result_block_without_page_or_attributes(rag_app):
    block, document = rag_app.build_search_result_block(_kb(text='本文だけ'))
    assert block['title'] == 'AAA-01.pdf' and block['source'] == 's3://kb/docs/AAA-01.pdf'
    assert [part['text'] for part in block['content']] == ['本文だけ']
    assert document['pageNumber'] is None


def test_search_result_block_truncates_like_references_block(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, 'RAG_CHUNK_MAX_CHARS', 50)
    raw = '  ' + 'い' * 120 + '  '
    block, _ = rag_app.build_search_result_block(_kb(text=raw))
    joined = ''.join(part['text'] for part in block['content'])
    legacy_body = rag_app.build_references_block([_kb(text=raw)]).splitlines()[1]
    assert joined == legacy_body == 'い' * 50 + '…'


def test_cited_messages_text_image_history_and_question(rag_app):
    history = [{'role': 'user', 'content': '前の質問'}, {'role': 'assistant', 'content': '前の回答'}]
    selected = [_kb(page=2, text='本文A'), _image(), _kb(uri='s3://kb/docs/BBB-02.pdf', text='本文B')]
    messages, sources = rag_app.build_cited_claude_messages('質問', selected, history)
    assert messages[:2] == [{'role': 'user', 'content': '前の質問'},
                            {'role': 'assistant', 'content': '前の回答'}]
    final = messages[2]
    assert final['role'] == 'user'
    types = [block['type'] for block in final['content']]
    assert types == ['search_result', 'search_result', 'text', 'image', 'text']
    assert final['content'][2]['text'] == '[図表] DDD-04.pdf p.3 の該当箇所は画像です。添付画像を参照してください。'
    assert final['content'][-1] == {'type': 'text', 'text': '質問'}
    assert [source['documentName'] for source in sources] == ['AAA-01.pdf', 'BBB-02.pdf']


def test_cited_messages_limit_images_like_legacy(rag_app):
    selected = [_kb()] + [_image(page=i) for i in range(1, 6)]
    messages, _ = rag_app.build_cited_claude_messages('q', selected)
    content = messages[-1]['content']
    assert sum(1 for block in content if block['type'] == 'image') == rag_app.MAX_IMAGE_BLOCKS
    assert sum(1 for block in content if block['type'] == 'text' and '[図表]' in block['text']) == 5


def test_converse_messages_convert_search_result(rag_app):
    messages, _ = rag_app.build_cited_claude_messages('q', [_kb(page=2, text='本文')])
    converse, system = rag_app.build_converse_messages(messages, 'sys', supports_images=True)
    assert system == [{'text': 'sys'}]
    assert converse[0]['content'][0] == {'searchResult': {
        'source': 's3://kb/docs/AAA-01.pdf#page=2', 'title': 'AAA-01.pdf p.2',
        'content': [{'text': '本文'}], 'citations': {'enabled': True}}}
    assert converse[0]['content'][1] == {'text': 'q'}


def test_eligibility_requires_text_and_excludes_law(rag_app):
    assert rag_app.is_api_citation_eligible([_kb()]) is True
    assert rag_app.is_api_citation_eligible([_image()]) is False
    assert rag_app.is_api_citation_eligible([]) is False
    assert rag_app.is_api_citation_eligible([_kb(), _kb(source_type='law')]) is False


def test_cited_system_prompt_replaces_only_rule_2(rag_app):
    captured = {}

    def fake_invoke(client, model_id, system_prompt, messages, **kwargs):
        captured['prompt'] = system_prompt
        return 'x', {}, 'end_turn'

    original = rag_app.invoke_generation
    rag_app.invoke_generation = fake_invoke
    try:
        rag_app.generate_response_with_claude('q', {'retrievalResults': [_kb()]}, None, 'normal')
    finally:
        rag_app.invoke_generation = original
    legacy = captured['prompt']
    assert hashlib.sha256(legacy.encode()).hexdigest()[:12] == LEGACY_NORMAL_PROMPT_VERSION
    cited = rag_app.api_citation_system_prompt(legacy)
    legacy_lines, cited_lines = legacy.splitlines(), cited.splitlines()
    assert len(legacy_lines) == len(cited_lines)
    changed = [i for i, (a, b) in enumerate(zip(legacy_lines, cited_lines)) if a != b]
    assert len(changed) == 1 and cited_lines[changed[0]].startswith('2. ')
    assert '本文に書かない' in cited and '5. 機種未指定の一般資料だけのときは' in cited


# --- 生成（app.py）: 切り替え・やり直し ---

class _Body:
    def __init__(self, value):
        self.value = value

    def read(self):
        return json.dumps(self.value).encode('utf-8')


class _InvokeClient:
    """invoke_model を受け、search_result があれば引用つきの応答を返す。"""

    def __init__(self, cited_response=None, fail_cited=False):
        self.calls = []
        self.cited_response = cited_response
        self.fail_cited = fail_cited

    def invoke_model(self, **kwargs):
        body = json.loads(kwargs['body'])
        self.calls.append(body)
        has_search = any(isinstance(block, dict) and block.get('type') == 'search_result'
                         for message in body['messages'] for block in
                         (message['content'] if isinstance(message['content'], list) else []))
        if has_search:
            if self.fail_cited:
                raise ValueError('search_result not supported')
            return {'body': _Body(self.cited_response)}
        return {'body': _Body({'content': [{'type': 'text', 'text': '従来の回答 AAA-01.pdf p.2'}],
                               'usage': {'input_tokens': 100, 'output_tokens': 10},
                               'stop_reason': 'end_turn'})}


CITED_INVOKE_RESPONSE = {
    'content': [
        {'type': 'text', 'text': '- 資料から分かること:\n  - '},
        {'type': 'text', 'text': '着工前に書類を確認する。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 0, 'start_block_index': 0,
             'end_block_index': 1, 'source': 's3://kb/docs/AAA-01.pdf#page=2',
             'title': 'AAA-01.pdf p.2', 'cited_text': '原文の秘匿テキスト'}]},
        {'type': 'text', 'text': '\n'},
    ],
    'usage': {'input_tokens': 120, 'output_tokens': 20}, 'stop_reason': 'end_turn',
}


@pytest.fixture
def invoke_profile(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, 'BEDROCK_MODEL_ID', 'global.anthropic.claude-sonnet-5')
    monkeypatch.setattr(rag_app, 'get_model_profile', lambda model_id: SimpleNamespace(
        api='invoke', sampling=False, adaptive=True, effort=True, thinking_disable=True,
        image_input=True))


def test_off_request_and_text_are_unchanged(rag_app, monkeypatch, invoke_profile):
    selected = [_kb(page=2, text='着工前に書類を確認する。')]
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': selected}, None, 'normal', return_meta=True)
    assert text == '従来の回答 AAA-01.pdf p.2'
    assert 'apiCitations' not in meta and meta['promptVersion'] == LEGACY_NORMAL_PROMPT_VERSION
    expected = rag_app.build_generation_request(
        client.calls[0]['system'],
        rag_app.build_claude_messages('q', selected, None), rag_app.BEDROCK_MODEL_ID)
    assert client.calls == [json.loads(json.dumps(expected))]


def test_on_builds_cited_text_and_references(rag_app, monkeypatch, invoke_profile, capsys):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb(page=2, text='着工前に書類を確認する。')]}, None, 'normal',
        return_meta=True, api_citations=True)
    assert text == '- 資料から分かること:\n  - 着工前に書類を確認する（AAA-01.pdf p.2）。\n'
    assert len(client.calls) == 1
    assert client.calls[0]['messages'][-1]['content'][0]['type'] == 'search_result'
    assert '本文に書かない' in client.calls[0]['system']
    assert meta['apiCitations']['mode'] == 'api'
    assert meta['apiCitations']['citedSpans'] == 1 and meta['apiCitations']['uncited'] is False
    assert meta['apiCitations']['references'] == [
        {'documentName': 'AAA-01.pdf', 'pageNumber': 2, 'sourceUri': 's3://kb/docs/AAA-01.pdf',
         'citedCount': 1}]
    assert meta['inputTokens'] == 120
    logged = capsys.readouterr().out
    assert 'generation_citations' in logged
    assert '原文の秘匿テキスト' not in logged and '着工前' not in logged and 'AAA-01' not in logged
    assert '原文の秘匿テキスト' not in json.dumps(meta, ensure_ascii=False)


def test_on_passes_the_answer_premise_to_the_cited_request(rag_app, monkeypatch, invoke_profile):
    # 機種で絞り込んだ回答（#256 の「この回答の前提」）でも、API の引用の経路に前提の本文が渡る。
    # 指示文には規則 8 が入るので、本文が無いと規則だけが残る。位置は従来の経路と同じ（質問の直前）
    premise = '【この回答の前提】機種: AXIEZ-LINKs'
    selected = [_kb(page=2, text='着工前に書類を確認する。')]
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    rag_app.generate_response_with_claude(
        'q', {'retrievalResults': selected, '_premise': premise}, None, 'normal',
        return_meta=True, api_citations=True)
    assert len(client.calls) == 1
    system, content = client.calls[0]['system'], client.calls[0]['messages'][-1]['content']
    assert content[0]['type'] == 'search_result'
    assert '8. 【この回答の前提】' in system and '本文に書かない' in system
    assert [block.get('text') for block in content[-2:]] == [
        premise, rag_app.build_question_text_for_claude('q', None)]
    # 前提が無い時は、前提のブロックも規則 8 も入らない
    client.calls.clear()
    rag_app.generate_response_with_claude(
        'q', {'retrievalResults': selected}, None, 'normal', return_meta=True, api_citations=True)
    assert '8. 【この回答の前提】' not in client.calls[0]['system']
    assert premise not in [block.get('text') for block in client.calls[0]['messages'][-1]['content']]


def test_on_falls_back_to_legacy_when_new_path_fails(rag_app, monkeypatch, invoke_profile, capsys):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', return_meta=True, api_citations=True)
    assert text == '従来の回答 AAA-01.pdf p.2'
    assert len(client.calls) == 2
    assert meta['apiCitations'] == {'mode': 'fallback', 'errorType': 'ValueError'}
    assert meta['promptVersion'] == LEGACY_NORMAL_PROMPT_VERSION
    logged = capsys.readouterr().out
    assert 'generation_citations_fallback' in logged and 'not supported' not in logged


def test_on_falls_back_when_response_shape_is_unexpected(rag_app, monkeypatch, invoke_profile):
    bad = {'content': [{'type': 'text', 'text': 'x', 'citations': 'broken'}],
           'usage': {}, 'stop_reason': 'end_turn'}
    client = _InvokeClient(bad)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', return_meta=True, api_citations=True)
    assert text == '従来の回答 AAA-01.pdf p.2'
    assert meta['apiCitations']['errorType'] == 'CitationResponseError'


def test_on_with_converse_profile(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, 'get_model_profile', lambda model_id: SimpleNamespace(
        api='converse', sampling=False, adaptive=False, effort=False, thinking_disable=False,
        image_input=True))

    class Client:
        def converse(self, **kwargs):
            self.kwargs = kwargs
            return {'output': {'message': {'content': [
                {'citationsContent': {'content': [{'text': '看板を掲示する。'}], 'citations': [
                    {'sourceContent': [{'text': '原文'}],
                     'location': {'searchResultLocation': {'searchResultIndex': 0, 'start': 0, 'end': 1}}}]}},
            ]}}, 'usage': {'inputTokens': 9, 'outputTokens': 3}, 'stopReason': 'end_turn'}

    client = Client()
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb(uri='s3://kb/docs/BBB-02.pdf', page=8, text='看板')]}, None,
        'normal', return_meta=True, api_citations=True)
    assert text == '看板を掲示する（BBB-02.pdf p.8）。'
    assert 'searchResult' in client.kwargs['messages'][0]['content'][0]
    assert meta['requestStyle'] == 'converse'


def test_on_with_uncited_answer_keeps_text(rag_app, monkeypatch, invoke_profile):
    response = {'content': [{'type': 'text', 'text': '資料からは確認できません。'}],
                'usage': {}, 'stop_reason': 'end_turn'}
    monkeypatch.setattr(rag_app, 'bedrock_runtime', _InvokeClient(response))
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb()]}, None, 'normal', return_meta=True, api_citations=True)
    assert text == '資料からは確認できません。'
    assert meta['apiCitations']['uncited'] is True and meta['apiCitations']['references'] == []


@pytest.mark.parametrize('kb_results,mode', [
    ({'retrievalResults': [], '_lawSelectedResults': [_kb(source_type='law')]}, 'law'),
    ({'retrievalResults': [_kb()], '_knowhow': {'matches': [{'knowledgeId': 'k1'}]}}, 'normal'),
    ({'retrievalResults': [_image()]}, 'normal'),
])
def test_on_but_out_of_scope_uses_legacy_path(rag_app, monkeypatch, invoke_profile, kb_results, mode):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', kb_results, None, mode, return_meta=True, api_citations=True)
    assert text == '従来の回答 AAA-01.pdf p.2'
    assert len(client.calls) == 1 and 'apiCitations' not in meta


# --- ハンドラ（応答・保存・トレース） ---

@pytest.fixture
def handler_env(monkeypatch, rag_app):
    saved = []
    monkeypatch.setattr(rag_app, 'get_caller_id', lambda event: 'user-1')
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *args, **kwargs: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *args: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *args, **kwargs: None)
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (False, []))
    monkeypatch.setattr(rag_app, 'CITATION_URI_MODE', 's3')
    monkeypatch.setattr(rag_app, 'save_message_to_dynamodb',
                        lambda **kwargs: saved.append(kwargs) or f'message-{len(saved)}')
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [_kb(page=2, text='着工前に書類を確認する。', score=0.8)]})
    return saved


def _event(**body):
    payload = {'query': '着工前に何を確認する？', 'filters': {'modelType': 'AXIEZ'}, **body}
    return {'body': json.dumps(payload, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'authorizer': {'claims': {'sub': 'user-1'}}}}


def test_handler_off_passes_no_new_argument_and_adds_no_fields(rag_app, monkeypatch, handler_env):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.update(kwargs)
        return '回答 AAA-01.pdf p.2'

    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', False)
    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    response = rag_app.handle_rag_request(_event(), None, 1.0)
    body = json.loads(response['body'])
    assert 'api_citations' not in seen
    assert 'references' not in body and body['content'] == '回答 AAA-01.pdf p.2'
    assert 'references' not in handler_env[-1]


def test_handler_on_returns_and_saves_references_without_cited_text(
        rag_app, monkeypatch, handler_env, invoke_profile):
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    response = rag_app.handle_rag_request(_event(), None, 1.0)
    assert response['statusCode'] == 200
    body = json.loads(response['body'])
    assert body['responseType'] == 'pages'
    assert body['content'] == '- 資料から分かること:\n  - 着工前に書類を確認する（AAA-01.pdf p.2）。\n'
    assert body['references'] == [{'documentName': 'AAA-01.pdf', 'sourceUri': 's3://kb/docs/AAA-01.pdf',
                                   'citedCount': 1, 'pageNumber': 2}]
    assistant = handler_env[-1]
    assert assistant['content'] == body['content']
    assert assistant['references'] == body['references']
    citations_trace = assistant['retrieval_trace']['generation']['citations']
    assert citations_trace == {'mode': 'api', 'citedSpans': 1, 'droppedCitations': 0,
                               'referenceCount': 1, 'uncited': False, 'fallbackErrorType': None}
    for value in (response['body'], json.dumps(assistant, ensure_ascii=False, default=str)):
        assert '原文の秘匿テキスト' not in value


def test_handler_on_fallback_records_trace_and_omits_references(
        rag_app, monkeypatch, handler_env, invoke_profile):
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', _InvokeClient(fail_cited=True))
    response = rag_app.handle_rag_request(_event(), None, 1.0)
    body = json.loads(response['body'])
    assert response['statusCode'] == 200 and body['content'] == '従来の回答 AAA-01.pdf p.2'
    assert 'references' not in body and 'references' not in handler_env[-1]
    trace = handler_env[-1]['retrieval_trace']['generation']['citations']
    assert trace['mode'] == 'fallback' and trace['fallbackErrorType'] == 'ValueError'


def test_handler_on_senpai_chat_uses_legacy_path(rag_app, monkeypatch, handler_env):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.update(kwargs)
        return '回答'

    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    monkeypatch.setattr(rag_app, 'ENVIRONMENT', 'dev')
    monkeypatch.setattr(rag_app, 'KNOWHOW_ENABLED', True)
    monkeypatch.setattr(rag_app, 'is_admin_caller', lambda event: True)
    monkeypatch.setattr(rag_app, 'load_index', lambda **kwargs: {})
    monkeypatch.setattr(rag_app, 'maybe_rewrite_search_query',
                        lambda *args, **kwargs: ('q', {'enabled': False}))
    monkeypatch.setattr(rag_app, 'search_index', lambda *args, **kwargs: {
        'matches': [], 'status': 'not_found', 'indexVersion': 'v1'})
    monkeypatch.setattr(rag_app, 'confirm_published', lambda matches: [])
    monkeypatch.setattr(rag_app, 'derive_kb_hints', lambda matches: [])
    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    response = rag_app.handle_rag_request(_event(includeKnowhow=True), None, 1.0)
    assert response['statusCode'] == 200
    assert 'api_citations' not in seen
    assert 'references' not in json.loads(response['body'])


def test_trace_builder_keeps_generation_without_citations_unchanged(load_rag_module):
    trace_module = load_rag_module('retrieval_trace_citations_test', 'retrieval_trace.py')
    trace = trace_module.build_retrieval_trace(generation={'inputTokens': 1}, generation_config={})
    assert 'citations' not in trace['generation']
    trace = trace_module.build_retrieval_trace(
        generation={'inputTokens': 1, 'citations': {
            'mode': 'api', 'citedSpans': 2, 'droppedCitations': 1, 'referenceCount': 1,
            'uncited': False, 'references': [{'documentName': 'secret.pdf'}]}},
        generation_config={})
    assert trace['generation']['citations'] == {
        'mode': 'api', 'citedSpans': 2, 'droppedCitations': 1, 'referenceCount': 1,
        'uncited': False, 'fallbackErrorType': None}
    assert trace['schemaVersion'] == 1


# --- Codex の指摘への対応（2026-12-01） ---

def test_markers_are_not_merged_across_an_uncited_sentence(cr):
    result = _render(cr, _cited('条件A。', 0), _plain('対象外です。'), _cited('条件B。', 0))
    assert result['text'] == '条件A（AAA-01.pdf p.2）。対象外です。条件B（AAA-01.pdf p.2）。'
    assert result['references'][0]['citedCount'] == 2


def test_adjacent_markers_of_the_same_source_still_merge(cr):
    result = _render(cr, _cited('書類を確認し、', 0), _cited('予定日も確認する。', 0))
    assert result['text'] == '書類を確認し、予定日も確認する（AAA-01.pdf p.2）。'
    result = _render(cr, _cited('書類を確認する。', 0), _plain(' '), _cited('予定日も確認する。', 0))
    assert result['text'] == '書類を確認する。 予定日も確認する（AAA-01.pdf p.2）。'


def test_same_name_and_page_with_different_uri_are_counted_separately(cr):
    sources = [
        {'documentName': 'manual.pdf', 'pageNumber': 3, 'sourceUri': 's3://kb/a/manual.pdf'},
        {'documentName': 'manual.pdf', 'pageNumber': 3, 'sourceUri': 's3://kb/b/manual.pdf'},
    ]
    result = cr.render_cited_answer([_cited('A。', 0), _plain('\n'), _cited('B。', 1)], sources)
    assert [(r['sourceUri'], r['citedCount']) for r in result['references']] == [
        ('s3://kb/a/manual.pdf', 1), ('s3://kb/b/manual.pdf', 1)]


def test_hidden_md_document_is_not_cited_and_indexes_do_not_shift(
        rag_app, monkeypatch, invoke_profile):
    hidden = _kb(uri='s3://kb/docs/secret-notes.md', text='内部メモ')
    visible = _kb(uri='s3://kb/docs/BBB-02.pdf', page=8, text='看板を掲示する。')
    response = {'content': [
        {'type': 'text', 'text': '内部の話。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 0, 'start_block_index': 0,
             'end_block_index': 1}]},
        {'type': 'text', 'text': '看板を掲示する。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 1, 'start_block_index': 0,
             'end_block_index': 1}]},
    ], 'usage': {}, 'stop_reason': 'end_turn'}
    client = _InvokeClient(response)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    messages, sources = rag_app.build_cited_claude_messages('q', [hidden, visible], None)
    # モデルには今までどおり見せる（search_result の並びも同じ）
    assert [b['type'] for b in messages[-1]['content'][:2]] == ['search_result', 'search_result']
    assert sources[0] is None and sources[1]['documentName'] == 'BBB-02.pdf'
    text, _meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [hidden, visible]}, None, 'normal', return_meta=True,
        api_citations=True)
    assert 'secret-notes' not in text and text.endswith('看板を掲示する（BBB-02.pdf p.8）。')
    rendered = rag_app.citation_rendering.render_cited_answer(
        rag_app.citation_rendering.blocks_from_invoke(response['content']), sources)
    assert rendered['text'] == '内部の話。看板を掲示する（BBB-02.pdf p.8）。'
    assert 'secret-notes' not in json.dumps(rendered, ensure_ascii=False)
    assert rendered['droppedCitations'] == 1
    assert [r['documentName'] for r in rendered['references']] == ['BBB-02.pdf']
    # 判定は従来の出典の採否（extract_citations_from_selected）と同じ
    _citations, documents = rag_app.extract_citations_from_selected([hidden, visible])
    assert [d['documentName'] for d in documents] == ['BBB-02.pdf']


def test_handler_hides_md_document_from_references(rag_app, monkeypatch, handler_env, invoke_profile):
    hidden = _kb(uri='s3://kb/docs/secret-notes.md', text='内部メモ', score=0.9)
    visible = _kb(page=2, text='着工前に書類を確認する。', score=0.8)
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [hidden, visible]})
    response = {'content': [
        {'type': 'text', 'text': 'メモがある。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 0, 'start_block_index': 0,
             'end_block_index': 1}]},
        {'type': 'text', 'text': '書類を確認する。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 1, 'start_block_index': 0,
             'end_block_index': 1}]},
    ], 'usage': {}, 'stop_reason': 'end_turn'}
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', _InvokeClient(response))
    result = rag_app.handle_rag_request(_event(), None, 1.0)
    body = json.loads(result['body'])
    assert body['content'].endswith('メモがある。書類を確認する（AAA-01.pdf p.2）。')
    assert [r['documentName'] for r in body['references']] == ['AAA-01.pdf']
    for value in (result['body'], json.dumps(handler_env[-1].get('references'), ensure_ascii=False)):
        assert 'secret-notes' not in value


def _slow_then_check(rag_app, monkeypatch, remaining, mode, kb_results, flag):
    """新しい経路が失敗した時点の残り時間を remaining 秒にして、やり直すかを返す。"""
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    # 時計を止める（期限を作ってから判定するまでの実行時間に、結果が左右されないように）
    monkeypatch.setattr(rag_app.time, 'monotonic', lambda: 1000.0)
    deadline = rag_app.time.monotonic() + remaining
    try:
        text, meta = rag_app.generate_response_with_claude(
            'q', kb_results, None, mode, return_meta=True, request_deadline=deadline,
            **{flag: True})
    except ValueError:
        return False, client
    return True, client


# しきい値（CITATION_FALLBACK_MIN_REMAINING_SECONDS = 10 秒）の両側も見る。時計を止めるので、判定の時点の残り時間は
# remaining と同じ（ちょうど 10 秒はやり直す）
@pytest.mark.parametrize('remaining,retried', [(60, True), (10.1, True), (10.0, True), (9.9, False), (1, False)])
def test_fallback_needs_enough_remaining_request_time_normal(
        rag_app, monkeypatch, invoke_profile, capsys, remaining, retried):
    done, client = _slow_then_check(
        rag_app, monkeypatch, remaining, 'normal', {'retrievalResults': [_kb(page=2)]},
        'api_citations')
    assert done is retried and len(client.calls) == (2 if retried else 1)
    if not retried:
        assert 'generation_citations_fallback_skipped' in capsys.readouterr().out


def test_fallback_without_deadline_keeps_previous_rule(rag_app, monkeypatch, invoke_profile):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, _meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', return_meta=True,
        api_citations=True)
    assert text == '従来の回答 AAA-01.pdf p.2' and len(client.calls) == 2


def test_handler_passes_request_deadline_only_when_citations_are_on(rag_app, monkeypatch, handler_env):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.clear()
        seen.update(kwargs)
        return '回答'

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', False)
    rag_app.handle_rag_request(_event(), None, 1.0)
    assert 'request_deadline' not in seen
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    rag_app.handle_rag_request(_event(), None, 1.0)
    assert isinstance(seen.get('request_deadline'), float)


# --- develop（ストリーミング #250・生成の時間切れ #277）との取り込み（2026-12-06） ---

class _StreamInvokeClient(_InvokeClient):
    """invoke_model_with_response_stream も受ける（ストリーミングの従来の経路）。"""

    def invoke_model_with_response_stream(self, **kwargs):
        body = json.loads(kwargs['body'])
        self.calls.append(body)
        chunks = [
            {'type': 'message_start', 'message': {'usage': {'input_tokens': 50}}},
            {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': '流れる'}},
            {'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': '回答'}},
            {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn'},
             'usage': {'output_tokens': 5}},
        ]
        return {'body': [{'chunk': {'bytes': json.dumps(c).encode('utf-8')}} for c in chunks]}


@pytest.mark.parametrize('mode,kb_results,flag', [
    ('normal', {'retrievalResults': [_kb(page=2, text='着工前に書類を確認する。')]}, 'api_citations'),
])
def test_streaming_ignores_api_citations_and_uses_legacy_path(
        rag_app, monkeypatch, invoke_profile, mode, kb_results, flag):
    # ストリーミング（on_text あり）では、切り替えがオンでも search_result を送らず従来の経路で流す
    client = _StreamInvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    streamed = []
    text, meta = rag_app.generate_response_with_claude(
        'q', kb_results, None, mode, return_meta=True, on_text=streamed.append, **{flag: True})
    assert text == '流れる回答' and streamed == ['流れる', '回答']
    assert 'apiCitations' not in meta and meta['promptVersion'] == LEGACY_NORMAL_PROMPT_VERSION
    assert len(client.calls) == 1
    assert all(block.get('type') != 'search_result'
               for message in client.calls[0]['messages']
               for block in (message['content'] if isinstance(message['content'], list) else []))


def test_handler_streaming_does_not_pass_citation_switches(rag_app, monkeypatch, handler_env):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.clear()
        seen.update(kwargs)
        return '回答'

    class Progress:
        def emit(self, name, data):
            pass

        def delta(self, text, kind=None):
            pass

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    rag_app.handle_rag_request(_event(), None, 1.0, progress=Progress())
    assert 'on_text' in seen
    assert 'api_citations' not in seen and 'request_deadline' not in seen
    rag_app.handle_rag_request(_event(), None, 1.0)
    assert seen.get('api_citations') is True and 'on_text' not in seen


def test_citation_path_timeout_is_not_retried_on_legacy_path(rag_app, monkeypatch, invoke_profile, capsys):
    # 新しい経路の時間切れは、残り時間があっても従来の経路でやり直さない（#277）
    from botocore.exceptions import ReadTimeoutError

    class TimeoutClient(_InvokeClient):
        def invoke_model(self, **kwargs):
            self.calls.append(json.loads(kwargs['body']))
            raise ReadTimeoutError(endpoint_url='https://bedrock-runtime.example')

    client = TimeoutClient()
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.generate_response_with_claude(
            'q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', return_meta=True,
            api_citations=True, request_deadline=rag_app.time.monotonic() + 60)
    assert len(client.calls) == 1
    assert 'generation_citations_fallback"' not in capsys.readouterr().out


def test_citation_path_uses_generation_deadline(rag_app, monkeypatch, invoke_profile):
    # 生成の期限に残りが無ければ、新しい経路も呼ばずに時間切れ（やり直さない）
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    with pytest.raises(rag_app.GenerationTimeoutError):
        rag_app.generate_response_with_claude(
            'q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', return_meta=True,
            api_citations=True, generation_deadline=rag_app.time.monotonic())
    assert client.calls == []


# やり直しの判定は、要求全体の期限と生成の期限のうち早い方で決める（時計を止めて、両方を渡す）
@pytest.mark.parametrize('request_remaining,generation_remaining,retried', [
    (60, 9, False),      # 生成の期限のほうが早く、残りが足りない
    (9, 11.5, False),    # 要求全体の期限のほうが早く、残りが足りない
    (11.5, 11.5, True),  # どちらも足りる
])
def test_citation_fallback_uses_the_earlier_of_two_deadlines(
        rag_app, monkeypatch, invoke_profile, request_remaining, generation_remaining, retried):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    monkeypatch.setattr(rag_app.time, 'monotonic', lambda: 1000.0)
    # 経過時間（8 秒の条件）も止めて、期限の比較だけを見る
    monkeypatch.setattr(rag_app.time, 'perf_counter', lambda: 500.0)
    kwargs = dict(return_meta=True, api_citations=True,
                  request_deadline=1000.0 + request_remaining,
                  generation_deadline=1000.0 + generation_remaining)
    if retried:
        rag_app.generate_response_with_claude('q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', **kwargs)
    else:
        with pytest.raises(ValueError):
            rag_app.generate_response_with_claude('q', {'retrievalResults': [_kb(page=2)]}, None, 'normal', **kwargs)
    assert len(client.calls) == (2 if retried else 1)


def test_handler_citation_answer_gets_model_unspecified_notice_once(
        rag_app, monkeypatch, handler_env, invoke_profile):
    # 前置きの注記は notice_prefix（answer_notices）の 1 回だけ。API の引用の本文にも付く
    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', _InvokeClient(CITED_INVOKE_RESPONSE))
    response = rag_app.handle_rag_request(_event(filters={}), None, 1.0)
    body = json.loads(response['body'])
    assert body['content'].startswith(rag_app.MODEL_UNSPECIFIED_NOTICE + '\n\n')
    assert body['content'].count(rag_app.MODEL_UNSPECIFIED_NOTICE) == 1
    assert body['content'].endswith('着工前に書類を確認する（AAA-01.pdf p.2）。\n')
    assert body['references'][0]['documentName'] == 'AAA-01.pdf'
