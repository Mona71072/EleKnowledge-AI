"""法令モードの出典を API の引用（search_result）で付ける経路（LAW_GENERATION_CITATIONS=on）のテスト。

- 法令の参照 1 件 = search_result 1 つ（title「法令名 条文」・source e-Gov の URL・本文の先頭に属性の 1 行）
- 引用の index → 出典（extract_law_citations と同じ採否）→ 本文に「（法令名 条文）」
- 切り替えは通常モードの GENERATION_CITATIONS と独立。オフでは要求・本文が従来と同じ
- 応答・ログ・保存に条文の本文・引用された原文（cited_text）を入れない
"""
import json
from types import SimpleNamespace

import pytest

LAW_TITLE = '建築基準法施行令'
LAW_NUMBER = '昭和二十五年政令第三百三十八号'
URL_3 = 'https://laws.e-gov.go.jp/law/325CO0000000338#Mp-At_129_3'
URL_4 = 'https://laws.e-gov.go.jp/law/325CO0000000338#Mp-At_129_4'
URL_SUPPL = 'https://laws.e-gov.go.jp/law/325CO0000000338#Mp-Sp'
BODY_3 = '第百二十九条の三　昇降路の本文の秘匿テキスト三'
BODY_4 = '第百二十九条の四　かごの構造の本文の秘匿テキスト四'
CITED_TEXT = '引用された原文の秘匿テキスト'
LABEL_3 = f'{LAW_TITLE} 第百二十九条の三'
LABEL_4 = f'{LAW_TITLE} 第百二十九条の四'


@pytest.fixture(autouse=True)
def generation_client_is_mock(rag_app, monkeypatch):
    """生成は従来の経路も API の引用の経路も invoke_generation_within_deadline が作るクライアント
    （_sync_generation_client）で呼ぶ。テストでは差し替えた bedrock_runtime を返す。"""
    monkeypatch.setattr(rag_app, '_sync_generation_client', lambda read_timeout: rag_app.bedrock_runtime)


def _law(provision='第百二十九条の四', url=URL_4, text=BODY_4, coverage='full',
         provision_type='本則', law_title=LAW_TITLE, score=0.9):
    metadata = {
        'x-amz-bedrock-kb-source-uri': f's3://law/kb/egov/{provision or provision_type}.txt',
        'x-amz-bedrock-kb-chunk-id': f'chunk-{provision or provision_type}',
        'source_type': 'law',
        'law_title': law_title,
        'law_number': LAW_NUMBER,
        'law_id': '325CO0000000338',
        'provision_type': provision_type,
        'source_url': url,
        'effective_date': '2025-06-01',
    }
    if provision is not None:
        metadata['provision_reference'] = provision
    result = {'score': score, 'content': {'text': text}, 'metadata': metadata,
              '_lawReferenceText': text}
    if coverage:
        result['_lawReferenceCoverage'] = coverage
        result['_lawReferenceReason'] = 'complete' if coverage == 'full' else 'reference_char_limit'
    return result


def _article3():
    return _law(provision='第百二十九条の三', url=URL_3, text=BODY_3)


def _article4():
    return _law()


def _law_kb(*results):
    return {'retrievalResults': [], '_lawSelectedResults': list(results)}


# --- 要求の組み立て ---

def test_law_search_result_block_shape(rag_app):
    block, source = rag_app.build_law_search_result_block(_article4())
    assert block['type'] == 'search_result'
    assert block['title'] == LABEL_4
    assert block['source'] == URL_4
    assert block['citations'] == {'enabled': True}
    assert [part['type'] for part in block['content']] == ['text', 'text']
    assert block['content'][0]['text'] == (
        f'[法令の属性] law_number={LAW_NUMBER} effective_date=2025-06-01 coverage=full '
        'coverage_reason=complete provision_type=本則\n')
    # 本文は従来の参照と同じ（reference_model_text）
    assert block['content'][1]['text'] == rag_app.reference_model_text(_article4()) == BODY_4
    assert source == {'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'pageNumber': None,
                      'sourceUri': URL_4, 'label': LABEL_4}


def test_law_block_keeps_partial_coverage_and_truncation_of_reference_text(rag_app):
    partial = _law(text='断片' * 10, coverage='partial')
    block, _source = rag_app.build_law_search_result_block(partial)
    assert 'coverage=partial coverage_reason=reference_char_limit' in block['content'][0]['text']
    assert block['content'][1]['text'] == rag_app.reference_model_text(partial)


def test_law_source_matches_extract_law_citations(rag_app):
    results = [_article3(), _law(url='http://example.com/x', provision='第一条'), _article4(),
               _law(provision=None, url=URL_SUPPL, provision_type='附則', text='附則の本文')]
    _citations, documents = rag_app.extract_law_citations(results)
    sources = [rag_app.law_citation_source_of(result) for result in results]
    usable = [source for source in sources if source is not None]
    assert [s['documentName'] for s in usable] == [d['documentName'] for d in documents]
    assert [s['sourceUri'] for s in usable] == [d['sourceUri'] for d in documents]
    assert sources[1] is None
    # 条文の無い出典（附則）は documentName の表記
    assert sources[3]['label'] == sources[3]['documentName'] == f'{LAW_NUMBER} 附則'
    # 法令名が無いときも documentName
    assert rag_app.law_citation_source_of(_law(law_title=''))['label'] == f'{LAW_NUMBER} 第百二十九条の四'


def test_cited_law_messages_keep_order_and_none_for_non_egov(rag_app):
    results = [_article3(), _law(url='https://example.com/law', provision='第一条'), _article4()]
    messages, sources = rag_app.build_cited_law_messages('昇降路は？', results, None)
    content = messages[-1]['content']
    assert [block['type'] for block in content] == ['search_result'] * 3 + ['text']
    assert [block['title'] for block in content[:3]] == [
        LABEL_3, f'{LAW_NUMBER} 第一条', LABEL_4]
    # e-Gov でない URL は source に出さない（出典にしない）
    assert 'example.com' not in json.dumps(content, ensure_ascii=False)
    assert sources[0]['label'] == LABEL_3 and sources[1] is None and sources[2]['label'] == LABEL_4
    assert content[-1] == {'type': 'text', 'text': '昇降路は？'}


def test_law_eligibility(rag_app):
    assert rag_app.is_law_api_citation_eligible([_article3()]) is True
    assert rag_app.is_law_api_citation_eligible([]) is False
    assert rag_app.is_law_api_citation_eligible(
        [_law(url='http://laws.e-gov.go.jp/x')]) is False  # https でない
    normal = {'score': 0.9, 'content': {'text': '本文'},
              'metadata': {'x-amz-bedrock-kb-source-uri': 's3://kb/a.pdf'}}
    assert rag_app.is_law_api_citation_eligible([_article3(), normal]) is False
    # 通常モードの判定は変えない（法令の参照を含むと対象外のまま）
    assert rag_app.is_api_citation_eligible([_article3()]) is False


def test_converse_messages_convert_law_search_result(rag_app):
    messages, _sources = rag_app.build_cited_law_messages('q', [_article4()], None)
    converted, _system = rag_app.build_converse_messages(messages, 'sys')
    block = converted[0]['content'][0]['searchResult']
    assert block['title'] == LABEL_4 and block['source'] == URL_4
    assert block['citations'] == {'enabled': True}


# --- 出典表記（citation_rendering） ---

def _cited(text, *indexes):
    return {'text': text, 'citations': [
        {'result_index': index, 'start': 0, 'end': 1} for index in indexes]}


def test_two_articles_of_same_law_get_separate_markers(rag_app):
    sources = [rag_app.law_citation_source_of(_article3()), rag_app.law_citation_source_of(_article4())]
    rendered = rag_app.citation_rendering.render_cited_answer([
        _cited('昇降路は壁で囲む。', 0), {'text': '\n', 'citations': []},
        _cited('かごは不燃材料で造る。', 1)], sources)
    assert rendered['text'] == (
        f'昇降路は壁で囲む（{LABEL_3}）。\nかごは不燃材料で造る（{LABEL_4}）。')
    assert rendered['references'] == [
        {'documentName': f'{LAW_NUMBER} 第百二十九条の三', 'pageNumber': None, 'sourceUri': URL_3,
         'citedCount': 1},
        {'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'pageNumber': None, 'sourceUri': URL_4,
         'citedCount': 1},
    ]


def test_one_span_citing_two_articles(rag_app):
    sources = [rag_app.law_citation_source_of(_article3()), rag_app.law_citation_source_of(_article4())]
    rendered = rag_app.citation_rendering.render_cited_answer(
        [_cited('昇降路とかごの規定がある。', 0, 1)], sources)
    assert rendered['text'] == f'昇降路とかごの規定がある（{LABEL_3}、{LABEL_4}）。'
    assert rendered['citedSpans'] == 1 and len(rendered['references']) == 2


def test_supplementary_label_and_dropped_citations(rag_app):
    results = [_law(provision=None, url=URL_SUPPL, provision_type='附則', text='附則の本文'),
               _law(url='https://example.com/law', provision='第一条')]
    _messages, sources = rag_app.build_cited_law_messages('q', results, None)
    rendered = rag_app.citation_rendering.render_cited_answer([
        _cited('経過措置がある。', 0), _cited('別の文。', 1), _cited('範囲外。', 5)], sources)
    assert rendered['text'] == f'経過措置がある（{LAW_NUMBER} 附則）。別の文。範囲外。'
    assert rendered['droppedCitations'] == 2 and rendered['citedSpans'] == 1


def test_normal_labels_are_unchanged(rag_app):
    cr = rag_app.citation_rendering
    assert cr.format_reference_label({'documentName': 'A.pdf', 'pageNumber': 2}) == 'A.pdf p.2'
    assert cr.format_reference_label({'documentName': 'A.pdf', 'pageNumber': None}) == 'A.pdf'


# --- 生成（app.py）: 切り替え・やり直し ---

class _Body:
    def __init__(self, value):
        self.value = value

    def read(self):
        return json.dumps(self.value, ensure_ascii=False).encode('utf-8')


LEGACY_TEXT = f'従来の回答（{LAW_TITLE}第百二十九条の四）'


class _InvokeClient:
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
        return {'body': _Body({'content': [{'type': 'text', 'text': LEGACY_TEXT}],
                               'usage': {'input_tokens': 100, 'output_tokens': 10},
                               'stop_reason': 'end_turn'})}


CITED_INVOKE_RESPONSE = {
    'content': [
        {'type': 'text', 'text': '- 法令本文から確認できること:\n  - '},
        {'type': 'text', 'text': '昇降路は壁で囲む。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 0, 'start_block_index': 1,
             'end_block_index': 2, 'source': URL_3, 'title': LABEL_3, 'cited_text': CITED_TEXT}]},
        {'type': 'text', 'text': '\n  - '},
        {'type': 'text', 'text': 'かごは不燃材料で造る。', 'citations': [
            {'type': 'search_result_location', 'search_result_index': 1, 'start_block_index': 1,
             'end_block_index': 2, 'source': URL_4, 'title': LABEL_4, 'cited_text': CITED_TEXT}]},
        {'type': 'text', 'text': '\n'},
    ],
    'usage': {'input_tokens': 120, 'output_tokens': 20}, 'stop_reason': 'end_turn',
}
EXPECTED_CITED_TEXT = (
    f'- 法令本文から確認できること:\n  - 昇降路は壁で囲む（{LABEL_3}）。\n'
    f'  - かごは不燃材料で造る（{LABEL_4}）。\n')


@pytest.fixture
def invoke_profile(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, 'BEDROCK_MODEL_ID', 'global.anthropic.claude-sonnet-5')
    monkeypatch.setattr(rag_app, 'get_model_profile', lambda model_id: SimpleNamespace(
        api='invoke', sampling=False, adaptive=True, effort=True, thinking_disable=True,
        image_input=True))


def test_off_law_request_and_text_are_unchanged(rag_app, monkeypatch, invoke_profile):
    selected = [_article3(), _article4()]
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', _law_kb(*selected), None, 'law', return_meta=True)
    assert text == LEGACY_TEXT and 'apiCitations' not in meta
    legacy_prompt = rag_app.LAW_SYSTEM_PROMPT_HEAD + rag_app.LAW_SYSTEM_PROMPT_TAIL
    expected = rag_app.build_generation_request(
        legacy_prompt, rag_app.build_claude_messages('q', selected, None), rag_app.BEDROCK_MODEL_ID)
    assert client.calls == [json.loads(json.dumps(expected))]


def test_normal_switch_alone_keeps_law_on_legacy_path(rag_app, monkeypatch, invoke_profile):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', _law_kb(_article3()), None, 'law', return_meta=True, api_citations=True)
    assert text == LEGACY_TEXT and 'apiCitations' not in meta and len(client.calls) == 1


def test_law_switch_alone_keeps_normal_on_legacy_path(rag_app, monkeypatch, invoke_profile):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    normal = {'score': 0.9, 'content': {'text': '本文'},
              'metadata': {'x-amz-bedrock-kb-source-uri': 's3://kb/docs/AAA-01.pdf'}}
    text, meta = rag_app.generate_response_with_claude(
        'q', {'retrievalResults': [normal]}, None, 'normal', return_meta=True,
        law_api_citations=True)
    assert text == LEGACY_TEXT and 'apiCitations' not in meta and len(client.calls) == 1


def test_law_prompt_replaces_only_rule_6(rag_app):
    legacy = rag_app.build_system_prompt('law')
    cited = rag_app.api_citation_law_system_prompt(legacy)
    legacy_lines, cited_lines = legacy.splitlines(), cited.splitlines()
    assert len(legacy_lines) == len(cited_lines)
    changed = [i for i, (a, b) in enumerate(zip(legacy_lines, cited_lines)) if a != b]
    assert len(changed) == 1 and cited_lines[changed[0]].startswith('6. ')
    assert '文末に出典の括弧書きを書かない' in cited and '文中で法令名・条文に触れるのはよい' in cited
    # オフの指示文は従来の定数のまま
    assert legacy == rag_app.LAW_SYSTEM_PROMPT_HEAD + rag_app.LAW_SYSTEM_PROMPT_TAIL


def test_law_on_with_invoke_builds_cited_text(rag_app, monkeypatch, invoke_profile, capsys):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', _law_kb(_article3(), _article4()), None, 'law', return_meta=True,
        law_api_citations=True)
    assert text == EXPECTED_CITED_TEXT
    assert len(client.calls) == 1
    request = client.calls[0]
    assert [b['title'] for b in request['messages'][-1]['content'][:2]] == [LABEL_3, LABEL_4]
    assert '文末に出典の括弧書きを書かない' in request['system']
    citations = meta['apiCitations']
    assert citations['mode'] == 'api' and citations['citedSpans'] == 2
    assert citations['droppedCitations'] == 0 and citations['uncited'] is False
    assert citations['references'] == [
        {'documentName': f'{LAW_NUMBER} 第百二十九条の三', 'pageNumber': None, 'sourceUri': URL_3,
         'citedCount': 1},
        {'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'pageNumber': None, 'sourceUri': URL_4,
         'citedCount': 1},
    ]
    logged = capsys.readouterr().out
    assert 'generation_citations' in logged
    for secret in (CITED_TEXT, BODY_3, BODY_4, LAW_TITLE, '第百二十九条'):
        assert secret not in logged
    assert CITED_TEXT not in json.dumps(meta, ensure_ascii=False)
    assert BODY_3 not in json.dumps(meta, ensure_ascii=False)


def test_law_on_with_converse_profile(rag_app, monkeypatch):
    monkeypatch.setattr(rag_app, 'get_model_profile', lambda model_id: SimpleNamespace(
        api='converse', sampling=False, adaptive=False, effort=False, thinking_disable=False,
        image_input=True))

    class Client:
        def converse(self, **kwargs):
            self.kwargs = kwargs
            return {'output': {'message': {'content': [
                {'citationsContent': {'content': [{'text': 'かごは不燃材料で造る。'}], 'citations': [
                    {'sourceContent': [{'text': CITED_TEXT}],
                     'location': {'searchResultLocation': {'searchResultIndex': 1, 'start': 0, 'end': 1}}}]}},
            ]}}, 'usage': {'inputTokens': 9, 'outputTokens': 3}, 'stopReason': 'end_turn'}

    client = Client()
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', _law_kb(_article3(), _article4()), None, 'law', return_meta=True,
        law_api_citations=True)
    assert text == f'かごは不燃材料で造る（{LABEL_4}）。'
    assert client.kwargs['messages'][0]['content'][1]['searchResult']['title'] == LABEL_4
    assert meta['requestStyle'] == 'converse'
    assert CITED_TEXT not in json.dumps(meta, ensure_ascii=False)


def test_law_on_falls_back_to_legacy_when_new_path_fails(rag_app, monkeypatch, invoke_profile, capsys):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', _law_kb(_article4()), None, 'law', return_meta=True, law_api_citations=True)
    assert text == LEGACY_TEXT
    assert len(client.calls) == 2
    assert meta['apiCitations'] == {'mode': 'fallback', 'errorType': 'ValueError'}
    # やり直しは従来の指示文
    assert client.calls[1]['system'] == rag_app.LAW_SYSTEM_PROMPT_HEAD + rag_app.LAW_SYSTEM_PROMPT_TAIL
    logged = capsys.readouterr().out
    assert 'generation_citations_fallback' in logged and 'not supported' not in logged


def test_law_on_slow_failure_is_not_retried(rag_app, monkeypatch, invoke_profile, capsys):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    monkeypatch.setattr(rag_app, 'CITATION_FALLBACK_MAX_ELAPSED_SECONDS', -1)
    with pytest.raises(ValueError):
        rag_app.generate_response_with_claude(
            'q', _law_kb(_article4()), None, 'law', return_meta=True, law_api_citations=True)
    assert len(client.calls) == 1
    assert 'generation_citations_fallback_skipped' in capsys.readouterr().out


@pytest.mark.parametrize('kb_results', [
    # 先輩チャット（ノウハウ候補あり）
    {'retrievalResults': [], '_lawSelectedResults': [_law()],
     '_knowhow': {'matches': [{'knowledgeId': 'KH-1'}]}},
    # 出典になる参照が無い（e-Gov でない URL だけ）
    {'retrievalResults': [], '_lawSelectedResults': [_law(url='https://example.com/law')]},
    # 参照なし
    {'retrievalResults': [], '_lawSelectedResults': []},
])
def test_law_on_but_out_of_scope_uses_legacy_path(rag_app, monkeypatch, invoke_profile, kb_results):
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    text, meta = rag_app.generate_response_with_claude(
        'q', kb_results, None, 'law', return_meta=True, law_api_citations=True)
    assert text == LEGACY_TEXT
    assert len(client.calls) == 1 and 'apiCitations' not in meta


# --- ハンドラ（応答・保存・トレース・切り替えの独立） ---

@pytest.fixture
def law_handler_env(monkeypatch, rag_app):
    saved = []
    monkeypatch.setattr(rag_app, 'get_caller_id', lambda event: 'user-1')
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *args, **kwargs: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *args: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *args, **kwargs: None)
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (False, []))
    monkeypatch.setattr(rag_app, 'CITATION_URI_MODE', 's3')
    monkeypatch.setattr(rag_app, 'ENVIRONMENT', 'dev')
    monkeypatch.setattr(rag_app, 'LAW_RAG_ENABLED', 'true')
    monkeypatch.setattr(rag_app, 'LAW_KNOWLEDGE_BASE_ID', 'LAWKB12345')
    monkeypatch.setattr(rag_app, 'save_message_to_dynamodb',
                        lambda **kwargs: saved.append(kwargs) or f'message-{len(saved)}')
    monkeypatch.setattr(rag_app, 'query_law_knowledge_base', lambda query: {
        'retrievalResults': [_article3(), _article4()]})
    monkeypatch.setattr(rag_app, 'prepare_law_references',
                        lambda selected, **kwargs: [_article3(), _article4()])
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [{'score': 0.9, 'content': {'text': '着工前に書類を確認する。'},
                              'metadata': {'x-amz-bedrock-kb-source-uri': 's3://kb/docs/AAA-01.pdf',
                                           'x-amz-bedrock-kb-chunk-id': 'c1'}}]})
    return saved


def _event(mode=None, **body):
    payload = {'query': '昇降路の規定は？', **body}
    if mode:
        payload['mode'] = mode
    if mode != 'law':
        payload['filters'] = {'modelType': 'AXIEZ'}
    return {'body': json.dumps(payload, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'authorizer': {'claims': {'sub': 'user-1'}}}}


@pytest.mark.parametrize('normal_on,law_on,mode,expected', [
    (False, False, 'law', set()),
    (False, False, None, set()),
    (False, True, 'law', {'law_api_citations'}),
    (False, True, None, set()),
    (True, False, 'law', set()),
    (True, False, None, {'api_citations'}),
])
def test_handler_switches_are_independent(rag_app, monkeypatch, law_handler_env,
                                          normal_on, law_on, mode, expected):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.update(kwargs)
        return '回答'

    monkeypatch.setattr(rag_app, 'GENERATION_CITATIONS', normal_on)
    monkeypatch.setattr(rag_app, 'LAW_GENERATION_CITATIONS', law_on)
    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    response = rag_app.handle_rag_request(_event(mode), None, 1.0)
    assert response['statusCode'] == 200
    assert {key for key in ('api_citations', 'law_api_citations') if key in seen} == expected
    assert 'references' not in json.loads(response['body'])


def test_handler_law_on_returns_and_saves_references_without_article_text(
        rag_app, monkeypatch, law_handler_env, invoke_profile):
    monkeypatch.setattr(rag_app, 'LAW_GENERATION_CITATIONS', True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', _InvokeClient(CITED_INVOKE_RESPONSE))
    response = rag_app.handle_rag_request(_event('law'), None, 1.0)
    assert response['statusCode'] == 200
    body = json.loads(response['body'])
    assert body['content'] == EXPECTED_CITED_TEXT
    assert body['references'] == [
        {'documentName': f'{LAW_NUMBER} 第百二十九条の三', 'sourceUri': URL_3, 'citedCount': 1},
        {'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'sourceUri': URL_4, 'citedCount': 1},
    ]
    # 従来の項目（sourceDocuments・citations）は変わらない
    citations, source_documents = rag_app.extract_law_citations([_article3(), _article4()])
    assert body['citations'] == citations
    for document in source_documents:
        document['relevance'] = float(document['relevance'])
    assert body['sourceDocuments'] == json.loads(json.dumps(source_documents, ensure_ascii=False))
    assistant = law_handler_env[-1]
    assert assistant['content'] == body['content']
    assert assistant['references'] == body['references']
    assert assistant['retrieval_trace']['generation']['citations'] == {
        'mode': 'api', 'citedSpans': 2, 'droppedCitations': 0, 'referenceCount': 2,
        'uncited': False, 'fallbackErrorType': None}
    saved_text = json.dumps(assistant, ensure_ascii=False, default=str)
    for value in (response['body'], saved_text):
        assert CITED_TEXT not in value
    # 条文の本文は応答に入らない（トレースの候補には従来どおり入る設計なので応答だけを見る）
    assert BODY_3 not in response['body'] and BODY_4 not in response['body']


def test_handler_law_off_body_matches_legacy(rag_app, monkeypatch, law_handler_env, invoke_profile):
    monkeypatch.setattr(rag_app, 'LAW_GENERATION_CITATIONS', False)
    client = _InvokeClient(CITED_INVOKE_RESPONSE)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    response = rag_app.handle_rag_request(_event('law'), None, 1.0)
    body = json.loads(response['body'])
    assert body['content'] == LEGACY_TEXT and 'references' not in body
    assert 'references' not in law_handler_env[-1]
    assert 'citations' not in (law_handler_env[-1]['retrieval_trace']['generation'] or {})
    assert all(block.get('type') != 'search_result'
               for block in client.calls[0]['messages'][-1]['content'])


def test_api_reference_list_keeps_egov_url_in_presigned_mode(rag_app, monkeypatch):
    class FakeS3:
        def generate_presigned_url(self, *args, **kwargs):
            raise AssertionError('e-Gov の URL は署名しない')

    monkeypatch.setattr(rag_app, 'CITATION_URI_MODE', 'presigned')
    monkeypatch.setattr(rag_app.boto3, 'client', lambda *args, **kwargs: FakeS3())
    rows = rag_app.api_reference_list([
        {'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'pageNumber': None, 'sourceUri': URL_4,
         'citedCount': 2}])
    assert rows == [{'documentName': f'{LAW_NUMBER} 第百二十九条の四', 'sourceUri': URL_4,
                     'citedCount': 2}]


# しきい値（CITATION_FALLBACK_MIN_REMAINING_SECONDS = 10 秒）の両側も見る。時計を止めるので、判定の時点の残り時間は
# remaining と同じ（ちょうど 10 秒はやり直す）
@pytest.mark.parametrize('remaining,retried', [(60, True), (10.1, True), (10.0, True), (9.9, False), (1, False)])
def test_law_fallback_needs_enough_remaining_request_time(
        rag_app, monkeypatch, invoke_profile, remaining, retried):
    client = _InvokeClient(fail_cited=True)
    monkeypatch.setattr(rag_app, 'bedrock_runtime', client)
    # 時計を止める（期限を作ってから判定するまでの実行時間に、結果が左右されないように）
    monkeypatch.setattr(rag_app.time, 'monotonic', lambda: 1000.0)
    deadline = rag_app.time.monotonic() + remaining
    if retried:
        text, _meta = rag_app.generate_response_with_claude(
            'q', _law_kb(_article4()), None, 'law', return_meta=True, law_api_citations=True,
            request_deadline=deadline)
        assert text == LEGACY_TEXT and len(client.calls) == 2
    else:
        with pytest.raises(ValueError):
            rag_app.generate_response_with_claude(
                'q', _law_kb(_article4()), None, 'law', return_meta=True, law_api_citations=True,
                request_deadline=deadline)
        assert len(client.calls) == 1


def test_handler_passes_request_deadline_to_law_only_when_on(rag_app, monkeypatch, law_handler_env):
    seen = {}

    def fake_generate(*args, **kwargs):
        seen.clear()
        seen.update(kwargs)
        return '回答'

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    monkeypatch.setattr(rag_app, 'LAW_GENERATION_CITATIONS', False)
    rag_app.handle_rag_request(_event('law'), None, 1.0)
    assert 'request_deadline' not in seen
    monkeypatch.setattr(rag_app, 'LAW_GENERATION_CITATIONS', True)
    rag_app.handle_rag_request(_event('law'), None, 1.0)
    assert isinstance(seen.get('request_deadline'), float)
