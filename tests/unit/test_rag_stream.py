"""速い回答のストリーミング（POST /rag/query/stream）。docs/design-2026-11-20-rag-streaming.md。

- 途中経過の順（受付 → 検索 → 資料の一覧 → 回答の続き）と、delta の連結 = done の content
- 口を渡さない同期の呼び出しは、今までどおり（ストリーミングの API を呼ばない）
- 入力の誤りは途中経過を出さず、通常の HTTP 応答になる
- 利用者の識別は x-amzn-request-context だけから取る
Bedrock・DynamoDB は呼ばない（検索・生成・保存を差し替える）。
"""
import http.client
import json
import uuid
import threading
from decimal import Decimal
from http.server import ThreadingHTTPServer

import pytest

QUESTION = '秘密の質問文ABC'
DOC_NAME = 'SECRET-DOC-123.pdf'
PARTS = ['資料から', '分かること:\n', '- 溝を確認する']


@pytest.fixture(scope='module')
def events_module(load_rag_module):
    return load_rag_module('rag_stream_events_test', 'stream_events.py')


@pytest.fixture(scope='module')
def stream_app(load_rag_module):
    return load_rag_module('rag_stream_app_test', 'stream_app.py')


class Collector:
    """ProgressSink と同じ口。受け取ったイベントを一覧に残す。"""

    def __init__(self):
        self.events = []
        self.first_event_ms = None
        self.first_delta_ms = None
        self.first_answer_delta_ms = None

    def emit(self, name, data):
        self.first_event_ms = self.first_event_ms or 1
        self.events.append((name, data))

    def delta(self, text, kind=None):
        if text:
            self.first_delta_ms = self.first_delta_ms or 2
            if kind is None:
                self.first_answer_delta_ms = self.first_answer_delta_ms or 3
            self.events.append(('delta', {'text': text} if kind is None else {'text': text, 'kind': kind}))

    def names(self):
        return [name for name, _ in self.events]

    def text(self):
        return ''.join(data['text'] for name, data in self.events if name == 'delta')


@pytest.fixture
def handler_env(monkeypatch, rag_app):
    saved = []
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *args, **kwargs: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *args: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *args, **kwargs: None)
    monkeypatch.setattr(rag_app, 'save_message_to_dynamodb',
                        lambda **kwargs: saved.append(kwargs) or f'message-{len(saved)}')
    monkeypatch.setattr(rag_app, 'maybe_rewrite_search_query',
                        lambda query, *args, **kwargs: (query, None))
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (False, []))
    monkeypatch.setattr(rag_app.question_model, 'model_from_question', lambda query: None)
    return saved


def _kb_result(score=0.8):
    return {'score': score, 'content': {'text': '本文'},
            'metadata': {'x-amz-bedrock-kb-source-uri': f's3://kb/{DOC_NAME}',
                         'x-amz-bedrock-kb-chunk-id': 'c1',
                         'x-amz-bedrock-kb-document-page-number': 3}}


def _event(**body):
    payload = {'query': QUESTION, **body}
    return {'body': json.dumps(payload, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'resourcePath': '/rag/query/stream',
                               'authorizer': {'claims': {'sub': 'user-1'}}}}


def _pages(monkeypatch, rag_app, calls=None):
    """検索は 1 件返し、生成は on_text があれば PARTS を順に渡す。"""
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [_kb_result()],
        '_traceSearch': {'requested': 30, 'returned': 1, 'afterPostFilter': 1}})

    def generate(*args, **kwargs):
        if calls is not None:
            calls.append(kwargs)
        on_text = kwargs.get('on_text')
        if on_text is not None:
            for part in PARTS:
                on_text(part)
        return ''.join(PARTS)

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', generate)


def _stream(rag_app, **body):
    sink = Collector()
    response = rag_app.handle_rag_request(_event(**body), None, 1.0, progress=sink)
    return sink, response, json.loads(response['body'])


# --- イベントの形 ---

def test_format_event_is_one_data_line_and_keeps_japanese(events_module):
    raw = events_module.format_event('delta', {'text': '一行目\n二行目', 'score': Decimal('0.5')})
    assert raw == 'event: delta\ndata: {"text":"一行目\\n二行目","score":0.5}\n\n'.encode('utf-8')
    assert raw.count(b'\n') == 3  # event 行・data 行・空行だけ


def test_sink_starts_on_first_emit_and_pings_only_when_idle(events_module):
    now = [100.0]
    written = []
    started = []
    sink = events_module.ProgressSink(written.append, on_start=lambda: started.append(True),
                                      clock=lambda: now[0])
    assert sink.ping_if_idle() is False  # 始まる前は何も送らない
    assert written == [] and started == []
    now[0] += 0.4
    sink.emit('stage', {'key': 'accepted'})
    assert started == [True] and sink.first_event_ms == 400
    now[0] += 9.0
    assert sink.ping_if_idle() is False
    now[0] += 1.5
    assert sink.ping_if_idle() is True
    assert written[-1] == events_module.PING
    assert sink.ping_if_idle() is False  # 送った直後は数え直し
    sink.delta('')
    assert sink.first_delta_ms is None
    sink.delta('あ')
    assert sink.first_delta_ms == 10900 and sink.delta_chars == 1


def test_sink_drops_an_event_it_cannot_serialize_without_raising(events_module, capsys):
    written = []
    sink = events_module.ProgressSink(written.append)
    sink.emit('sources', {'bad': object(), 'secret': '秘密の本文'})  # 例外を出さない
    assert written == [] and sink.started is False
    line = json.loads(capsys.readouterr().out.strip())
    assert line == {'event': 'stream_emit_failed', 'name': 'sources', 'errorType': 'TypeError'}
    sink.delta(None)
    sink.delta(123)
    sink.emit('stage', {'key': 'accepted'})  # 次のイベントは送れる
    assert len(written) == 1


def test_sink_closes_quietly_when_the_client_is_gone(events_module):
    def broken(_data):
        raise BrokenPipeError()

    sink = events_module.ProgressSink(broken)
    sink.emit('stage', {'key': 'accepted'})  # 例外を出さない
    assert sink.closed is True
    sink.delta('続き')  # 閉じた後も呼べる（回答の保存まで走り切るため）
    assert sink.ping_if_idle() is False


# --- 途中経過の順と中身 ---

def test_pages_events_in_order_and_deltas_equal_content(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    sink, response, body = _stream(rag_app, omitNotices=True)
    assert response['statusCode'] == 200
    assert sink.names() == ['stage', 'context', 'stage', 'stage', 'sources', 'stage',
                            'delta', 'delta', 'delta']
    stages = [data for name, data in sink.events if name == 'stage']
    assert stages[0]['key'] == 'accepted' and stages[0]['sessionId'] == body['sessionId']
    assert stages[1] == {'key': 'search', 'state': 'start'}
    assert stages[2] == {'key': 'search', 'state': 'done', 'count': 1}
    assert stages[3] == {'key': 'answer', 'state': 'start'}
    assert sink.text() == body['content'] == ''.join(PARTS)
    # 保存される本文も同じ
    assert handler_env[-1]['content'] == body['content']


def test_sources_event_matches_the_final_response(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    sink, _, body = _stream(rag_app)
    sources = dict(sink.events)['sources']
    assert sources['pageCandidates'] == body['pageCandidates']
    assert sources['citations'] == body['citations']
    assert json.loads(json.dumps(sources['sourceDocuments'], default=float)) == body['sourceDocuments']
    assert len(body['sourceDocuments']) == 1
    assert sources['assumptions'] == body['assumptions']
    # 資料の一覧は、回答の続きより前
    assert sink.names().index('sources') < sink.names().index('delta')


def test_notice_is_sent_as_the_first_delta(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    sink, _, body = _stream(rag_app)  # 機種未指定・omitNotices なし
    deltas = [data for name, data in sink.events if name == 'delta']
    # 注記（kind 付き）→ 生成本文（kind 無し）の順
    assert deltas[0] == {'text': rag_app.MODEL_UNSPECIFIED_NOTICE + '\n\n', 'kind': 'notice'}
    assert deltas[1:] == [{'text': part} for part in PARTS]
    assert sink.text() == body['content']
    assert body['content'] == rag_app.MODEL_UNSPECIFIED_NOTICE + '\n\n' + ''.join(PARTS)


def test_context_carries_the_model_read_from_the_question(rag_app, monkeypatch, handler_env):
    monkeypatch.setattr(rag_app.question_model, 'model_from_question', lambda query: 'AXIEZ-LINKs')
    _pages(monkeypatch, rag_app)
    sink, _, body = _stream(rag_app)
    assert dict(sink.events)['context'] == {'modelFromQuestion': 'AXIEZ-LINKs'}
    assert sink.text() == body['content']
    assert body['content'].startswith(rag_app.question_model.notice('AXIEZ-LINKs'))


def test_only_the_stream_passes_on_text(rag_app, monkeypatch, handler_env):
    calls = []
    _pages(monkeypatch, rag_app, calls)
    _stream(rag_app)
    assert calls[-1]['on_text'] is not None
    # 同期は今までどおり（on_text は渡さない）
    rag_app.handle_rag_request(_event(), None, 1.0)
    assert 'on_text' not in calls[-1]


def test_senpai_chat_is_rejected_before_any_event_even_when_law_is_open(rag_app, monkeypatch, handler_env):
    """設計 S8・10.4 L1: 先輩チャットは同期のまま。入口で断り、途中経過も保存も無い。"""
    calls = []
    _pages(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'all')
    # 先輩チャットの手前の検査（開発環境の管理者だけ）を通す
    monkeypatch.setattr(rag_app, 'ENVIRONMENT', 'dev')
    monkeypatch.setattr(rag_app, 'KNOWHOW_ENABLED', True)
    event = _event(includeKnowhow=True)
    event['requestContext']['authorizer']['claims']['cognito:groups'] = 'admin'
    sink = Collector()
    response = rag_app.handle_rag_request(event, None, 1.0, progress=sink)
    assert response['statusCode'] == 400
    assert json.loads(response['body'])['message'] == 'Streaming supports the normal and law modes only'
    assert sink.events == [] and calls == [] and handler_env == []


# --- 法令モード（設計 10 章。第 1 段: API の引用なし・既定オフ） ---

LAW_PARTS = ['建築基準法施行令', '第129条の', '3 によれば…']
EGOV_URL = 'https://laws.e-gov.go.jp/law/325CO0000000338'


def _law_result(provision, score=0.8):
    return {'score': score, 'content': {'text': '条文の断片'},
            'metadata': {'x-amz-bedrock-kb-source-uri': f's3://law/{provision}.md',
                         'source_url': EGOV_URL, 'law_id': '325CO0000000338',
                         'law_title': '建築基準法施行令', 'law_number': '昭和二十五年政令第三百三十八号',
                         'effective_date': '2026-04-01', 'provision_type': 'article',
                         'provision_reference': provision}}


def _law(monkeypatch, rag_app, calls=None, results=None):
    """法令の検索は 2 件返し、全文補完は coverage を付け、生成は on_text があれば LAW_PARTS を順に渡す。"""
    monkeypatch.setattr(rag_app, 'law_rag_is_enabled', lambda *args: True)
    found = [_law_result('第百二十九条の三'), _law_result('第百二十九条の四', 0.7)] if results is None else results
    monkeypatch.setattr(rag_app, 'query_law_knowledge_base', lambda *args, **kwargs: {
        'retrievalResults': found, '_traceSearch': {'requested': 30, 'returned': len(found)}})

    def prepare(selected, **kwargs):
        prepared = []
        for index, result in enumerate(selected):
            full = index == 0
            prepared.append({**result, '_lawReferenceCoverage': 'full' if full else 'partial',
                             '_lawReferenceReason': 'full_text' if full else 'budget'})
        return prepared

    monkeypatch.setattr(rag_app, 'prepare_law_references', prepare)
    # 通常の検索を呼んだら失敗させる（法令は法令専用の KB だけを使う）
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query',
                        lambda *args, **kwargs: pytest.fail('normal KB must not be searched in law mode'))

    def generate(*args, **kwargs):
        if calls is not None:
            calls.append({'mode': args[3] if len(args) > 3 else kwargs.get('mode'), **kwargs})
        on_text = kwargs.get('on_text')
        if on_text is not None:
            for part in LAW_PARTS:
                on_text(part)
        return ''.join(LAW_PARTS)

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', generate)


def _law_event(groups=None, **body):
    event = _event(mode='law', **body)
    if groups is not None:
        event['requestContext']['authorizer']['claims']['cognito:groups'] = groups
    return event


@pytest.mark.parametrize('law_audience', ['all', 'off'])
def test_senpai_tagged_law_request_is_rejected_even_inside_the_law_audience(
        rag_app, monkeypatch, handler_env, law_audience):
    """先輩チャットの識別子が付いた法令の要求（includeKnowhow なし）も先輩チャットの要求。法令の対象でも断る。

    対象が off の時も、同期へのやり直しを許す 403 StreamingNotAllowed より先に 400 を返す。
    """
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', law_audience)
    monkeypatch.setattr(rag_app, 'ENVIRONMENT', 'dev')
    monkeypatch.setattr(rag_app, 'query_law_knowledge_base',
                        lambda *args, **kwargs: pytest.fail('law KB must not be searched'))
    event = _law_event(groups='admin', senpaiConversationId=str(uuid.uuid4()), senpaiTurnId=str(uuid.uuid4()))
    sink = Collector()
    response = rag_app.handle_rag_request(event, None, 1.0, progress=sink)
    assert response['statusCode'] == 400
    assert json.loads(response['body'])['message'] == 'Streaming supports the normal and law modes only'
    assert sink.events == [] and calls == [] and handler_env == []


def _rag_request_lines(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()
            if line.startswith('{') and '"rag_request"' in line]


def test_law_streaming_is_off_unless_configured(rag_app, monkeypatch):
    """既定（環境変数が無い）は誰も法令のストリームを使えない。"""
    import os

    assert 'RAG_STREAMING_LAW_AUDIENCE' not in os.environ
    assert rag_app.RAG_STREAMING_LAW_AUDIENCE == 'off'
    for groups in (None, 'admin', ['admin'], 'keyman'):
        assert rag_app.law_streaming_allowed_for(_law_event(groups)) is False


def test_by_default_a_law_stream_is_refused_with_403_before_any_work(
        rag_app, monkeypatch, handler_env, capsys):
    """既定では、通常モードのストリームを使える管理者でも、法令は 403 StreamingNotAllowed。

    検索・生成・保存・途中経過のどれも起きない（画面は同期の POST /rag/query で 1 回だけやり直す）。
    #250 の head ではここが 400 ValidationError だった（API の契約の変更）。
    """
    calls = []
    _law(monkeypatch, rag_app, calls)
    searched = []
    monkeypatch.setattr(rag_app, 'query_law_knowledge_base',
                        lambda *args, **kwargs: searched.append(args) or {'retrievalResults': []})
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_stream_request(_law_event('admin'), None, sink)
    assert response['statusCode'] == 403
    body = json.loads(response['body'])
    assert body == {'error': 'Forbidden', 'code': 'StreamingNotAllowed',
                    'message': 'Streaming is not available for this user'}
    assert response['headers']['Access-Control-Allow-Origin'] == '*'
    assert sink.events == [] and calls == [] and searched == [] and handler_env == []
    lines = _rag_request_lines(capsys)
    assert len(lines) == 1 and lines[0]['streamed'] is True and lines[0]['mode'] == 'law'
    assert lines[0]['statusCode'] == 403
    assert QUESTION not in json.dumps(lines[0], ensure_ascii=False)


@pytest.mark.parametrize('law_audience', ['off', '', 'on', 'true', 'everyone', 'admins'])
@pytest.mark.parametrize('groups', [None, 'admin', 'keyman'])
def test_law_stream_is_refused_for_every_value_but_admin_and_all(
        rag_app, monkeypatch, handler_env, law_audience, groups):
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', law_audience)
    sink = Collector()
    response = rag_app.handle_rag_request(_law_event(groups), None, 1.0, progress=sink)
    assert response['statusCode'] == 403
    assert json.loads(response['body'])['code'] == 'StreamingNotAllowed'
    assert sink.events == [] and calls == [] and handler_env == []


@pytest.mark.parametrize('groups', [None, '', 'keyman', 'keyman,viewer', ['keyman']])
def test_law_audience_admin_refuses_non_admins(rag_app, monkeypatch, handler_env, groups):
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_rag_request(_law_event(groups), None, 1.0, progress=sink)
    assert response['statusCode'] == 403
    assert json.loads(response['body'])['code'] == 'StreamingNotAllowed'
    assert sink.events == [] and calls == [] and handler_env == []


def test_law_audience_ignores_values_sent_by_the_client(rag_app, monkeypatch, handler_env):
    """SECURITY: 管理者かどうかは検証済みのクレームだけで決める（本文の groups・isAdmin は見ない）。"""
    _law(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'admin')
    event = _law_event('keyman')
    event['body'] = json.dumps({'query': QUESTION, 'mode': 'law', 'isAdmin': True,
                                'groups': ['admin'], 'cognito:groups': 'admin'}, ensure_ascii=False)
    response = rag_app.handle_rag_request(event, None, 1.0, progress=Collector())
    assert response['statusCode'] == 403


@pytest.mark.parametrize('law_audience,groups', [('admin', 'admin'), ('admin', ['keyman', 'admin']),
                                                 ('all', None), ('all', 'keyman')])
def test_law_stream_events_in_order_and_deltas_equal_content(
        rag_app, monkeypatch, handler_env, law_audience, groups):
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', law_audience)
    sink = Collector()
    response = rag_app.handle_rag_request(_law_event(groups), None, 1.0, progress=sink)
    body = json.loads(response['body'])
    assert response['statusCode'] == 200 and body['responseType'] == 'pages'
    # 法令には冒頭の注記が無いので、最初の delta は生成した本文
    assert sink.names() == ['stage', 'context', 'stage', 'stage', 'sources', 'stage',
                            'delta', 'delta', 'delta']
    stages = [data for name, data in sink.events if name == 'stage']
    assert stages[0] == {'key': 'accepted', 'sessionId': body['sessionId']}
    assert stages[1] == {'key': 'search', 'state': 'start'}
    assert stages[2] == {'key': 'search', 'state': 'done', 'count': 2}  # 生成に渡す条文の件数
    assert stages[3] == {'key': 'answer', 'state': 'start'}
    assert dict(sink.events)['context'] == {'modelFromQuestion': None}
    assert sink.text() == body['content'] == ''.join(LAW_PARTS)
    assert handler_env[-1]['content'] == body['content'] and handler_env[-1]['rag_mode'] == 'law'
    # 生成は法令モードで、ストリーミングの口を渡している（API の引用の設定は渡さない）
    assert calls[-1]['mode'] == 'law' and calls[-1]['on_text'] is not None


def test_law_sources_carry_the_law_citation_and_coverage_of_the_final_response(
        rag_app, monkeypatch, handler_env):
    """設計 10.4 L4: sources は条文の全文補完の後に送り、同期の done と同じ出典の項目を持つ。"""
    _law(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_rag_request(_law_event('admin'), None, 1.0, progress=sink)
    body = json.loads(response['body'])
    sources = dict(sink.events)['sources']
    assert sources['pageCandidates'] == [] == body['pageCandidates']
    assert sources['citations'] == body['citations']
    streamed_docs = json.loads(json.dumps(sources['sourceDocuments'], default=float))
    assert streamed_docs == body['sourceDocuments']
    assert [doc['referenceCoverage'] for doc in streamed_docs] == ['full', 'partial']
    assert [doc['referenceCoverageReason'] for doc in streamed_docs] == ['full_text', 'budget']
    assert all(doc['lawCitation']['sourceUrl'] == EGOV_URL for doc in streamed_docs)
    assert streamed_docs[0]['lawCitation']['provisionReference'] == '第百二十九条の三'
    # 保存される出典も同じ
    saved_docs = json.loads(json.dumps(handler_env[-1]['source_documents'], default=float))
    assert saved_docs == body['sourceDocuments']
    assert sink.names().index('sources') < sink.names().index('delta')


def test_law_stream_matches_the_sync_law_answer(rag_app, monkeypatch, handler_env):
    """同じ検索・生成なら、ストリームの done は同期の 200 と同じ中身（ID と時刻を除く）。"""
    _law(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'all')
    streamed = json.loads(rag_app.handle_rag_request(
        _law_event(), None, 1.0, progress=Collector())['body'])
    synced = json.loads(rag_app.handle_rag_request(_law_event(), None, 1.0)['body'])
    ignore = {'sessionId', 'userMessageId', 'aiMessageId', 'timestamp', 'sessionTitle'}
    assert {k: v for k, v in streamed.items() if k not in ignore} == {
        k: v for k, v in synced.items() if k not in ignore}


def test_law_not_found_sends_no_deltas_and_no_sources(rag_app, monkeypatch, handler_env):
    _law(monkeypatch, rag_app, results=[])
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_rag_request(_law_event('admin'), None, 1.0, progress=sink)
    body = json.loads(response['body'])
    assert body['responseType'] == 'not_found'
    assert body['content'].startswith('現行法令データから十分な根拠を確認できませんでした')
    assert sink.names() == ['stage', 'context', 'stage', 'stage']
    assert [data for name, data in sink.events if name == 'stage'][1:] == [
        {'key': 'search', 'state': 'start'}, {'key': 'search', 'state': 'done', 'count': 0}]


def test_law_feature_unavailable_comes_before_the_streaming_audience(rag_app, monkeypatch, handler_env):
    """設計 10.4 L3: 法令機能が無効なら、対象の設定に関係なく同期と同じ 403 FeatureUnavailable。

    code が StreamingNotAllowed ではないので、画面は同期へやり直さない（同期でも同じ 403 になる）。
    """
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'law_rag_is_enabled', lambda *args: False)
    for law_audience in ('off', 'admin', 'all'):
        monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', law_audience)
        sink = Collector()
        response = rag_app.handle_rag_request(_law_event('admin'), None, 1.0, progress=sink)
        assert response['statusCode'] == 403
        body = json.loads(response['body'])
        assert body['error'] == 'FeatureUnavailable' and 'code' not in body
        assert sink.events == [] and calls == []


def test_law_refusal_order_validation_auth_then_session_then_audience(rag_app, monkeypatch, handler_env):
    """設計 10.4 L3: 入力の誤り（400）→ 認証（401）→ 会話の所有・モード（404・409）→ 法令の対象の外（403）。"""
    _law(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'off')

    def status(event):
        return rag_app.handle_rag_request(event, None, 1.0, progress=Collector())['statusCode']

    assert status(_law_event('admin', query='')) == 400
    unauthenticated = _law_event()
    unauthenticated['requestContext']['authorizer'] = {}
    assert status(unauthenticated) == 401
    monkeypatch.setattr(rag_app, 'owns_session', lambda session_id, user_id: False)
    assert status(_law_event('admin', sessionId='session-other')) == 404
    monkeypatch.setattr(rag_app, 'owns_session', lambda session_id, user_id: True)
    monkeypatch.setattr(rag_app, 'get_session_rag_mode', lambda session_id: 'normal')
    assert status(_law_event('admin', sessionId='session-normal')) == 409
    monkeypatch.setattr(rag_app, 'get_session_rag_mode', lambda session_id: 'law')
    monkeypatch.setattr(rag_app, 'get_session_senpai_conversation_id', lambda session_id: (False, None))
    assert status(_law_event('admin', sessionId='session-law')) == 403
    assert handler_env == []


def test_law_audience_does_not_open_the_normal_mode_or_widen_the_stream(
        rag_app, monkeypatch, handler_env):
    """法令の対象は通常モードの対象（RAG_STREAMING_AUDIENCE）の内側だけで効く。"""
    _law(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', 'all')
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_stream_request(_law_event('keyman'), None, sink)
    assert response['statusCode'] == 403 and sink.events == [] and handler_env == []
    response = rag_app.handle_stream_request(_law_event('admin'), None, Collector())
    assert response['statusCode'] == 200


@pytest.mark.parametrize('law_audience', ['off', 'admin', 'all'])
def test_sync_law_route_is_unchanged_by_the_law_audience(rag_app, monkeypatch, handler_env, law_audience):
    """設計 10.4 L9: 同期の法令の経路は、対象の設定に関係なく今までどおり（ストリーミングの API を使わない）。"""
    calls = []
    _law(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_LAW_AUDIENCE', law_audience)
    response = rag_app.handle_rag_request(_law_event(None), None, 1.0)
    assert response['statusCode'] == 200 and 'on_text' not in calls[-1]
    assert json.loads(response['body'])['content'] == ''.join(LAW_PARTS)


# --- 定型文・入力の誤り ---

def test_not_found_and_clarify_send_no_deltas(rag_app, monkeypatch, handler_env):
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [], '_traceSearch': {'requested': 30, 'returned': 0, 'afterPostFilter': 0}})
    sink, _, body = _stream(rag_app)
    assert body['responseType'] == 'not_found'
    assert 'delta' not in sink.names() and 'sources' not in sink.names()
    # 検索は start だけで終わらせず、0 件で完了を知らせる
    assert [data for name, data in sink.events if name == 'stage'][1:] == [
        {'key': 'search', 'state': 'start'}, {'key': 'search', 'state': 'done', 'count': 0}]

    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (True, ['症状は？']))
    sink, _, body = _stream(rag_app)
    assert body['responseType'] == 'clarify'
    assert sink.names() == ['stage', 'context']


def test_validation_error_emits_nothing(rag_app, handler_env):
    sink = Collector()
    response = rag_app.handle_rag_request(
        {'body': json.dumps({'query': ''}), 'httpMethod': 'POST',
         'requestContext': {'authorizer': {'claims': {'sub': 'user-1'}}}}, None, 1.0, progress=sink)
    assert response['statusCode'] == 400
    assert sink.events == []


def test_sync_call_emits_nothing_and_content_is_unchanged(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    response = rag_app.handle_rag_request(_event(), None, 1.0)
    body = json.loads(response['body'])
    assert body['content'] == rag_app.MODEL_UNSPECIFIED_NOTICE + '\n\n' + ''.join(PARTS)


# --- 生成（Bedrock のストリーミング API） ---

def test_converse_stream_passes_text_and_skips_thinking(rag_app):
    class Client:
        def converse_stream(self, **kwargs):
            self.kwargs = kwargs
            return {'stream': [
                {'messageStart': {'role': 'assistant'}},
                {'contentBlockDelta': {'delta': {'reasoningContent': {'text': '考え中'}}}},
                {'contentBlockDelta': {'delta': {'text': 'あい'}}},
                {'contentBlockDelta': {'delta': {'text': 'う'}}},
                {'messageStop': {'stopReason': 'end_turn'}},
                {'metadata': {'usage': {'inputTokens': 10, 'outputTokens': 3}}},
            ]}

    got = []
    client = Client()
    text, usage, stop = rag_app._converse_stream(
        client, 'model-x', [{'role': 'user', 'content': [{'text': 'q'}]}], [{'text': 's'}],
        {'maxTokens': 100}, 'answer', got.append)
    assert got == ['あい', 'う']
    assert (text, stop) == ('あいう', 'end_turn')
    assert usage['inputTokens'] == 10 and usage['outputTokens'] == 3
    assert client.kwargs['modelId'] == 'model-x'


def test_invoke_model_stream_passes_text_deltas(rag_app):
    def chunk(data):
        return {'chunk': {'bytes': json.dumps(data).encode('utf-8')}}

    class Client:
        def invoke_model_with_response_stream(self, **kwargs):
            return {'body': [
                chunk({'type': 'message_start', 'message': {'usage': {'input_tokens': 7}}}),
                chunk({'type': 'content_block_delta', 'delta': {'type': 'thinking_delta', 'thinking': 'x'}}),
                chunk({'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': 'かき'}}),
                chunk({'type': 'content_block_delta', 'delta': {'type': 'text_delta', 'text': 'く'}}),
                chunk({'type': 'message_delta', 'delta': {'stop_reason': 'end_turn'},
                       'usage': {'output_tokens': 4}}),
            ]}

    got = []
    text, usage, stop = rag_app._invoke_model_stream(Client(), 'model-y', '{}', 'answer', got.append)
    assert got == ['かき', 'く']
    assert text == 'かきく' and stop == 'end_turn'
    assert usage['inputTokens'] == 7 and usage['outputTokens'] == 4


# --- 記録 ---

def test_stream_request_logs_one_line_without_text(rag_app, monkeypatch, handler_env, capsys):
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'all')
    sink = Collector()
    rag_app.handle_stream_request(_event(), None, sink)
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()
             if line.startswith('{') and '"rag_request"' in line]
    assert len(lines) == 1
    assert lines[0]['streamed'] is True
    assert lines[0]['firstEventMs'] == 1 and lines[0]['firstDeltaMs'] == 2
    assert lines[0]['firstAnswerDeltaMs'] == 3
    assert QUESTION not in json.dumps(lines[0], ensure_ascii=False)
    assert PARTS[0] not in json.dumps(lines[0], ensure_ascii=False)


# --- 対象の利用者（管理者だけ／全員） ---

def _event_with_groups(groups):
    event = _event()
    if groups is not None:
        event['requestContext']['authorizer']['claims']['cognito:groups'] = groups
    return event


@pytest.mark.parametrize('audience', ['admin', '', 'all-users', 'everyone'])
@pytest.mark.parametrize('groups', [None, '', 'keyman', 'keyman,viewer', ['keyman']])
def test_non_admin_is_refused_before_any_work_unless_audience_is_all(
        rag_app, monkeypatch, handler_env, capsys, audience, groups):
    """対象が全員でなければ、管理者以外は 403。検索・生成・保存・途中経過のどれも起きない。"""
    calls = []
    _pages(monkeypatch, rag_app, calls)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', audience)
    sink = Collector()
    response = rag_app.handle_stream_request(_event_with_groups(groups), None, sink)
    assert response['statusCode'] == 403
    assert json.loads(response['body'])['code'] == 'StreamingNotAllowed'
    assert sink.events == [] and calls == [] and handler_env == []
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()
             if line.startswith('{') and '"rag_request"' in line]
    assert len(lines) == 1 and lines[0]['streamed'] is True


@pytest.mark.parametrize('groups', ['admin', 'keyman,admin', ['admin']])
def test_admin_can_stream_when_audience_is_admin(rag_app, monkeypatch, handler_env, groups):
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'admin')
    sink = Collector()
    response = rag_app.handle_stream_request(_event_with_groups(groups), None, sink)
    assert response['statusCode'] == 200 and sink.text().endswith(''.join(PARTS))


def test_everyone_can_stream_when_audience_is_all(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'all')
    sink = Collector()
    response = rag_app.handle_stream_request(_event_with_groups(None), None, sink)
    assert response['statusCode'] == 200 and sink.text().endswith(''.join(PARTS))


def test_the_sync_route_does_not_look_at_the_streaming_audience(rag_app, monkeypatch, handler_env):
    """同期の回答は、対象の設定に関係なく今までどおり全員が使える。"""
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'admin')
    response = rag_app.handle_rag_request(_event_with_groups(None), None, 1.0)
    assert response['statusCode'] == 200


# --- HTTP の入口（stream_app） ---

def test_build_event_takes_identity_only_from_request_context(stream_app):
    headers = {'x-amzn-request-context': json.dumps({
        'requestId': 'r1', 'resourcePath': '/rag/query/stream',
        'authorizer': {'claims': {'sub': 'real-user'}}})}
    event = stream_app.build_event('POST', '/rag/query/stream', headers,
                                   json.dumps({'query': 'q', 'userId': 'forged'}))
    assert event['requestContext']['authorizer']['claims']['sub'] == 'real-user'
    assert event['resource'] == '/rag/query/stream' and event['httpMethod'] == 'POST'
    # ヘッダーが無い・壊れているときは、識別なし（空）になる
    assert stream_app.build_event('POST', '/x', {}, '{}')['requestContext'] == {}
    assert stream_app.build_event('POST', '/x', {'x-amzn-request-context': '[1]'}, '{}')['requestContext'] == {}


class FakeRagApp:
    """handle_stream_request の差し替え。mode で動きを選ぶ。"""

    def __init__(self):
        self.events = []

    def handle_stream_request(self, event, context, progress):
        self.events.append(event)
        body = json.loads(event['body'] or '{}')
        if body.get('case') == 'invalid':
            return {'statusCode': 400, 'headers': {'Content-Type': 'application/json',
                                                   'Access-Control-Allow-Origin': '*'},
                    'body': json.dumps({'message': 'Query is required'})}
        progress.emit('stage', {'key': 'accepted', 'sessionId': 's1'})
        if body.get('case') == 'error':
            return {'statusCode': 500, 'headers': {}, 'body': json.dumps({'message': 'failed'})}
        progress.delta('こん')
        progress.delta('にちは')
        return {'statusCode': 200, 'headers': {},
                'body': json.dumps({'content': 'こんにちは', 'sessionId': 's1'}, ensure_ascii=False)}


@pytest.fixture
def server(stream_app, monkeypatch):
    fake = FakeRagApp()
    monkeypatch.setattr(stream_app, '_app', fake)
    httpd = ThreadingHTTPServer(('127.0.0.1', 0), stream_app.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield httpd.server_port, fake
    httpd.shutdown()
    httpd.server_close()


def _request(port, method, path, body=None, headers=None):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=10)
    data = json.dumps(body).encode('utf-8') if body is not None else None
    connection.request(method, path, body=data, headers=headers or {})
    response = connection.getresponse()
    text = response.read().decode('utf-8')
    connection.close()
    return response, text


def _parse_events(text):
    events = []
    for block in text.strip().split('\n\n'):
        lines = block.split('\n')
        if lines[0].startswith(':'):
            continue
        events.append((lines[0][len('event: '):], json.loads(lines[1][len('data: '):])))
    return events


def test_http_stream_ends_with_done_equal_to_the_sync_body(server):
    port, fake = server
    context = json.dumps({'authorizer': {'claims': {'sub': 'real-user'}}})
    response, text = _request(port, 'POST', '/rag/query/stream', {'query': 'q'},
                              {'x-amzn-request-context': context})
    assert response.status == 200
    assert response.getheader('Content-Type').startswith('text/event-stream')
    assert response.getheader('Access-Control-Allow-Origin') == '*'
    events = _parse_events(text)
    assert [name for name, _ in events] == ['stage', 'delta', 'delta', 'done']
    assert ''.join(data['text'] for name, data in events if name == 'delta') == events[-1][1]['content']
    assert fake.events[-1]['requestContext']['authorizer']['claims']['sub'] == 'real-user'


def test_http_invalid_input_is_a_plain_400_not_a_stream(server):
    port, _ = server
    response, text = _request(port, 'POST', '/rag/query/stream', {'case': 'invalid'})
    assert response.status == 400
    assert response.getheader('Content-Type') == 'application/json'
    assert json.loads(text) == {'message': 'Query is required'}


def test_http_failure_after_start_is_an_error_event(server):
    port, _ = server
    response, text = _request(port, 'POST', '/rag/query/stream', {'case': 'error'})
    assert response.status == 200  # 始まった後は 200 のまま。error イベントで知らせる
    assert _parse_events(text)[-1] == ('error', {'message': 'failed'})


def test_http_rejects_get_other_paths_and_large_bodies(server, stream_app):
    port, fake = server
    assert _request(port, 'GET', '/')[0].status == 200  # Web Adapter の起動確認
    assert _request(port, 'GET', '/rag/query/stream')[0].status == 405
    assert _request(port, 'POST', '/rag/query', {'query': 'q'})[0].status == 404
    big = {'query': 'あ' * stream_app.MAX_BODY_BYTES}
    assert _request(port, 'POST', '/rag/query/stream', big)[0].status == 413
    assert fake.events == []


# --- 見出しの生成の呼び先 ---

def test_session_title_is_enqueued_to_the_sync_function_when_configured(rag_app, monkeypatch):
    calls = []
    monkeypatch.setattr(rag_app, 'SESSION_TITLE_LLM_ENABLED', True)
    monkeypatch.setattr(rag_app, 'SESSION_TITLE_MODEL_ID', 'model-x')
    monkeypatch.setattr(rag_app.lambda_client, 'invoke', lambda **kwargs: calls.append(kwargs))
    monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'rag-stream-itai')
    monkeypatch.setenv('SESSION_TITLE_FUNCTION_NAME', 'rag-itai')
    rag_app.enqueue_session_title('s1', 'm1', 'user-1', QUESTION)
    assert calls[-1]['FunctionName'] == 'rag-itai'
    # 未設定なら今までどおり自分自身
    monkeypatch.delenv('SESSION_TITLE_FUNCTION_NAME')
    rag_app.enqueue_session_title('s1', 'm1', 'user-1', QUESTION)
    assert calls[-1]['FunctionName'] == 'rag-stream-itai'


# --- テンプレート（phase2-template.yaml） ---

def _phase2_template(name='phase2-template.yaml'):
    from pathlib import Path

    import yaml

    class Loader(yaml.SafeLoader):
        pass

    def construct(loader, _suffix, node):
        if isinstance(node, yaml.ScalarNode):
            return loader.construct_scalar(node)
        if isinstance(node, yaml.SequenceNode):
            return loader.construct_sequence(node, deep=True)
        return loader.construct_mapping(node, deep=True)

    Loader.add_multi_constructor('!', construct)
    path = Path(__file__).resolve().parents[2] / 'infrastructure' / 'sam' / name
    return yaml.load(path.read_text(encoding='utf-8'), Loader=Loader)


def test_template_stream_function_is_off_by_default_and_mirrors_rag():
    template = _phase2_template()
    assert template['Parameters']['RagStreamingEnabled']['Default'] == 'false'
    assert template['Conditions']['RagStreamingOn'] == ['RagStreamingEnabled', 'true']
    resources = template['Resources']
    stream = resources['RagStreamFunction']
    rag = resources['RagFunction']['Properties']
    assert stream['Condition'] == 'RagStreamingOn'
    properties = stream['Properties']
    assert properties['Handler'] == 'run.sh'
    assert properties['CodeUri'] == rag['CodeUri'] and properties['Role'] == rag['Role']
    assert properties['Timeout'] == 'RagStreamLambdaTimeout'
    assert '753240598075:layer:LambdaAdapterLayerX86:${LambdaWebAdapterLayerVersion}' in properties['Layers'][0]
    # 同じ処理を動かすので、rag の設定はすべて同じ値で持つ。足すのは Web Adapter の 3 つと見出しの呼び先だけ
    env = dict(properties['Environment']['Variables'])
    extra = {name: env.pop(name) for name in (
        'AWS_LAMBDA_EXEC_WRAPPER', 'AWS_LWA_INVOKE_MODE', 'PORT', 'SESSION_TITLE_FUNCTION_NAME',
        'RAG_STREAMING_AUDIENCE', 'RAG_STREAMING_LAW_AUDIENCE')}
    assert env == rag['Environment']['Variables']
    assert extra == {'AWS_LAMBDA_EXEC_WRAPPER': '/opt/bootstrap', 'AWS_LWA_INVOKE_MODE': 'response_stream',
                     'PORT': '8080', 'SESSION_TITLE_FUNCTION_NAME': 'rag-${Environment}',
                     'RAG_STREAMING_AUDIENCE': 'RagStreamingAudience',
                     'RAG_STREAMING_LAW_AUDIENCE': 'RagStreamingLawAudience'}
    # 対象は既定で管理者だけ。全員に開くのはパラメータの切り替えで行う
    audience = template['Parameters']['RagStreamingAudience']
    assert audience['Default'] == 'admin' and audience['AllowedValues'] == ['admin', 'all']
    # 法令モードは既定オフ（設計 10.4 L2）。同期の rag 関数には渡さない（同期は対象の設定を見ない）
    law_audience = template['Parameters']['RagStreamingLawAudience']
    assert law_audience['Default'] == 'off' and law_audience['AllowedValues'] == ['off', 'admin', 'all']
    assert 'RAG_STREAMING_LAW_AUDIENCE' not in rag['Environment']['Variables']


def test_template_stream_route_is_post_only_with_streaming_integration():
    template = _phase2_template()
    events = template['Resources']['RagStreamFunction']['Properties']['Events']
    assert list(events) == ['RagStreamApi']
    route = events['RagStreamApi']['Properties']
    assert route['Path'] == '/rag/query/stream' and route['Method'] == 'POST'
    assert route['RestApiId'] == 'RagApi'  # 同じ API（Cognito・IP 制限・WAF は今のまま）
    assert route['ResponseTransferMode'] == 'RESPONSE_STREAM'
    assert 'Auth' not in route  # 既定の Cognito オーソライザーを外さない
    # 統合のタイムアウトは関数のタイムアウト（既定値）と同じ
    default_timeout = template['Parameters']['RagStreamLambdaTimeout']['Default']
    assert route['TimeoutInMillis'] == default_timeout * 1000


def test_template_preflight_is_answered_by_api_gateway_not_the_function():
    """OPTIONS は API Gateway が返す（SAM の Cors）。stream_app には do_OPTIONS が無い。"""
    api = _phase2_template()['Resources']['RagApi']['Properties']
    assert 'OPTIONS' in api['Cors']['AllowMethods'] and 'POST' in api['Cors']['AllowMethods']
    assert 'Authorization' in api['Cors']['AllowHeaders']
    assert api['Auth']['AddDefaultAuthorizerToCorsPreflight'] is False


def test_template_stream_policy_only_adds_the_streaming_invoke():
    template = _phase2_template()
    policy = template['Resources']['RagStreamBedrockPolicy']
    assert policy['Condition'] == 'RagStreamingOn'
    assert policy['Properties']['Roles'] == ['RagLambdaRole']
    statements = policy['Properties']['PolicyDocument']['Statement']
    assert [statement['Action'] for statement in statements] == [
        ['bedrock:InvokeModelWithResponseStream'], ['bedrock:InvokeModelWithResponseStream']]
    assert all(statement['Resource'] != '*' for statement in statements)


def test_run_sh_starts_the_stream_app_with_lf_line_endings():
    from pathlib import Path

    raw = (Path(__file__).resolve().parents[2] / 'lambda' / 'rag' / 'rag-function' / 'run.sh').read_bytes()
    assert raw.startswith(b'#!/bin/bash\n')
    assert b'\r' not in raw  # CRLF だと Lambda 上で起動に失敗する
    # -u（バッファなし）で起動する。無いと、print で出すログ（rag_request など）が
    # Web Adapter の下で CloudWatch に届かない（2026-11-27 に共有 dev で確認: 4 回の実行でアプリの行が 0）。
    # コメントの行は見ない。実際に走る行が 1 つだけで、それが -u 付きであること。
    commands = [line.strip() for line in raw.decode('utf-8').splitlines()
                if line.strip() and not line.lstrip().startswith('#')]
    assert commands == ['PYTHONPATH=$PYTHONPATH:$LAMBDA_RUNTIME_DIR exec python -u stream_app.py']


# --- 監視テンプレート（monitoring-template.yaml）: ストリーミングのアラーム（設計 6.4） ---

STREAM_ALARMS = {
    'RagStreamDurationMaxAlarm': 'P1-rag-stream-duration-max',
    'RagStreamDurationP90Alarm': 'P2-rag-stream-duration-p90',
    'RagStreamFirstTextP90Alarm': 'P2-rag-stream-first-text-p90',
    'RagStreamAnswerLostAlarm': 'P1-rag-stream-answer-lost',
    'RagStreamErrorsAlarm': 'P1-rag-stream-errors',
    'RagStreamThrottlesAlarm': 'P1-rag-stream-throttles',
}


def test_monitoring_stream_alarms_exist_only_where_the_function_name_is_given():
    template = _phase2_template('monitoring-template.yaml')
    assert template['Parameters']['RagStreamFunctionName']['Default'] == ''
    assert template['Conditions']['HasRagStream'] == [['RagStreamFunctionName', '']]
    resources = template['Resources']
    stream_resources = {name for name in resources if name.startswith('RagStream')}
    assert stream_resources == set(STREAM_ALARMS) | {'RagStreamFirstTextFilter', 'RagStreamAnswerLostFilter',
                                                     'RagStreamLatencyFilter', 'RagStreamLawLatencyFilter',
                                                     'RagStreamKbZeroHitFilter', 'RagStreamErrorLinesFilter'}
    for name in stream_resources:
        assert resources[name]['Condition'] == 'HasRagStream', name
    for name, suffix in STREAM_ALARMS.items():
        props = resources[name]['Properties']
        assert props['AlarmName'] == '${ProjectName}-${Environment}-' + suffix
        assert props['AlarmActions'] == ['AlertTopic']
        # 復旧（OK）の通知は P1 だけ。P2 は ALARM だけを通知する（2026-12-03）
        if suffix.startswith('P1-'):
            assert props['OKActions'] == ['AlertTopic']
        else:
            assert 'OKActions' not in props
        assert props['TreatMissingData'] == 'notBreaching'
        assert '§5.9' in props['AlarmDescription']


def test_monitoring_stream_alarm_thresholds_follow_the_design():
    template = _phase2_template('monitoring-template.yaml')
    params, resources = template['Parameters'], template['Resources']
    assert params['RagStreamDurationMaxThresholdMs']['Default'] == 100000  # 制限時間 120 秒の手前
    assert params['RagStreamDurationP90ThresholdMs']['Default'] == 20000
    assert params['RagStreamFirstTextP90ThresholdMs']['Default'] == 10000
    # 制限時間より手前で鳴らす
    timeout_ms = _phase2_template()['Parameters']['RagStreamLambdaTimeout']['Default'] * 1000
    assert params['RagStreamDurationMaxThresholdMs']['Default'] < timeout_ms

    dimensions = [{'Name': 'FunctionName', 'Value': 'RagStreamFunctionName'}]
    longest = resources['RagStreamDurationMaxAlarm']['Properties']
    assert (longest['Namespace'], longest['MetricName'], longest['Statistic'], longest['Period']) == (
        'AWS/Lambda', 'Duration', 'Maximum', 300)
    assert longest['Dimensions'] == dimensions and longest['Threshold'] == 'RagStreamDurationMaxThresholdMs'
    p90 = resources['RagStreamDurationP90Alarm']['Properties']
    # 1 件の遅い回答では鳴らさない: 5 分ごとの p90 が超えた 5 分が、直近 1 時間に 3 つ以上（2026-12-03）
    # 関数の Duration ではなく、通常モードの rag_request 行から作る数字を見る（設計 10 章 L10。法令の時間を混ぜない）
    assert (p90['Namespace'], p90['MetricName'], p90['ExtendedStatistic'], p90['Period']) == (
        '${ProjectName}/${Environment}/Rag', 'StreamLatencyMs', 'p90', 300)
    assert (p90['EvaluationPeriods'], p90['DatapointsToAlarm']) == (12, 3)
    assert p90['EvaluationWindow'] == {'WallClockWindow': {'Timezone': 'UTC'}}
    assert 'Dimensions' not in p90 and p90['Threshold'] == 'RagStreamDurationP90ThresholdMs'
    errors = resources['RagStreamErrorsAlarm']['Properties']
    assert (errors['Namespace'], errors['MetricName'], errors['Statistic'], errors['Period'], errors['Threshold']) == (
        'AWS/Lambda', 'Errors', 'Sum', 300, 1)
    assert errors['Dimensions'] == dimensions and errors['ComparisonOperator'] == 'GreaterThanOrEqualToThreshold'


def test_monitoring_sync_only_detections_also_cover_the_stream_function():
    """同期の関数（rag）だけを見ていた検知が、ストリームの関数（rag-stream）も見る（2026-12-09）。

    通常モードのストリーミングを全員に広げると、通常モードの回答は rag-stream の側で処理される。
    検索 0 件・エラー行のフィルターは、同期と同じ条件で、同じメトリクスに足す（今のアラームが両方を数える）。
    スロットルは関数ごとの数字なので、ストリームの関数のアラームを別に持つ。
    """
    resources = _phase2_template('monitoring-template.yaml')['Resources']
    for sync_name, stream_name in (('KbZeroHitFilter', 'RagStreamKbZeroHitFilter'),
                                   ('RagErrorLinesFilter', 'RagStreamErrorLinesFilter')):
        sync, stream = resources[sync_name]['Properties'], resources[stream_name]['Properties']
        assert 'Condition' not in resources[sync_name]
        assert resources[stream_name]['Condition'] == 'HasRagStream'
        assert sync['LogGroupName'] == [
            'HasRagFunctionName',
            '/aws/lambda/${RagFunctionName}',
            '/aws/lambda/rag-${Environment}',
        ]
        assert stream['LogGroupName'] == '/aws/lambda/${RagStreamFunctionName}'
        # 条件と、数字の行き先（名前空間・名前・値・既定値）は同期と同じ
        assert stream['FilterPattern'] == sync['FilterPattern']
        assert stream['MetricTransformations'] == sync['MetricTransformations']
    # 2 つのフィルターが足す先を、今のアラームが見ている
    zero_hit = resources['KbZeroHitFilter']['Properties']['MetricTransformations'][0]
    for alarm in ('KbZeroHitWarningAlarm', 'KbZeroHitAlarm'):
        props = resources[alarm]['Properties']
        assert (props['Namespace'], props['MetricName']) == (zero_hit['MetricNamespace'], zero_hit['MetricName'])
    error_lines = resources['RagErrorLinesFilter']['Properties']['MetricTransformations'][0]
    props = resources['RagErrorLinesAlarm']['Properties']
    assert (props['Namespace'], props['MetricName']) == (error_lines['MetricNamespace'], error_lines['MetricName'])
    # エラー行の保存クエリも、ストリームの関数がある環境では両方のロググループを読む
    # （このテストの読み込みでは、!If は中身の一覧だけになる: 条件・真の時・偽の時）
    groups = resources['QueryRagErrors']['Properties']['LogGroupNames']
    rag_log_group = [
        'HasRagFunctionName',
        '/aws/lambda/${RagFunctionName}',
        '/aws/lambda/rag-${Environment}',
    ]
    assert groups == [
        'HasRagStream',
        [rag_log_group, '/aws/lambda/${RagStreamFunctionName}'],
        [rag_log_group],
    ]
    # どちらの関数の行かが分かるよう、ロググループの列を出す
    first_line = resources['QueryRagErrors']['Properties']['QueryString'].splitlines()[0]
    assert first_line.startswith('fields ')
    assert '@log' in [column.strip() for column in first_line[len('fields '):].split(',')]

    sync, stream = resources['RagThrottlesAlarm']['Properties'], resources['RagStreamThrottlesAlarm']['Properties']
    assert stream['Dimensions'] == [{'Name': 'FunctionName', 'Value': 'RagStreamFunctionName'}]
    for key in ('Namespace', 'MetricName', 'Statistic', 'Period', 'EvaluationPeriods', 'Threshold',
                'ComparisonOperator', 'TreatMissingData'):
        assert stream[key] == sync[key], key


def test_monitoring_stream_log_metrics_read_the_rag_request_line_of_the_stream_function():
    resources = _phase2_template('monitoring-template.yaml')['Resources']
    first = resources['RagStreamFirstTextFilter']['Properties']
    assert first['LogGroupName'] == '/aws/lambda/${RagStreamFunctionName}'
    # 文字が出なかった行（firstDeltaMs が null）は数えない。0 を既定値にすると p90 が下がるので置かない
    assert first['FilterPattern'] == '{ $.event = "rag_request" && $.streamed IS TRUE && $.firstDeltaMs >= 0 }'
    metric = first['MetricTransformations'][0]
    assert metric['MetricValue'] == '$.firstDeltaMs' and 'DefaultValue' not in metric
    first_alarm = resources['RagStreamFirstTextP90Alarm']['Properties']
    assert (first_alarm['Namespace'], first_alarm['MetricName']) == (metric['MetricNamespace'], metric['MetricName'])
    assert (first_alarm['ExtendedStatistic'], first_alarm['Period']) == ('p90', 300)
    assert (first_alarm['EvaluationPeriods'], first_alarm['DatapointsToAlarm']) == (12, 3)
    assert first_alarm['Threshold'] == 'RagStreamFirstTextP90ThresholdMs'

    lost = resources['RagStreamAnswerLostFilter']['Properties']
    assert lost['LogGroupName'] == '/aws/lambda/${RagStreamFunctionName}'
    # 対象の外の 403 は数えない（500 以上だけ）
    assert lost['FilterPattern'] == '{ $.event = "rag_request" && $.streamed IS TRUE && $.statusCode >= 500 }'
    lost_metric = lost['MetricTransformations'][0]
    assert lost_metric['MetricValue'] == '1' and lost_metric['DefaultValue'] == 0
    lost_alarm = resources['RagStreamAnswerLostAlarm']['Properties']
    assert (lost_alarm['Namespace'], lost_alarm['MetricName']) == (lost_metric['MetricNamespace'], lost_metric['MetricName'])
    assert (lost_alarm['Statistic'], lost_alarm['Period'], lost_alarm['Threshold']) == ('Sum', 300, 1)


def test_stream_request_line_has_the_fields_the_log_metrics_read(rag_app, monkeypatch, handler_env, capsys):
    """フィルタが読む項目（event・streamed・statusCode・firstDeltaMs）が、実際の 1 行にある。"""
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'all')
    rag_app.handle_stream_request(_event(), None, Collector())
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith('{')]
    line = next(item for item in lines if item.get('event') == 'rag_request')
    assert line['streamed'] is True and line['statusCode'] == 200
    assert isinstance(line['firstDeltaMs'], int) and 'latencyMs' in line
    # 時間の数字は mode で分ける。通常モードの行は必ず "normal"（無い行はどちらにも入らない）
    assert line['mode'] == 'normal' and isinstance(line['latencyMs'], int)


def test_amplify_turns_normal_mode_streaming_on_for_everyone():
    """通常モードのストリーミングは全員が対象（2026-12-09 itai 決定。サーバー側は RagStreamingAudience=all）。"""
    from pathlib import Path

    import yaml

    text = (Path(__file__).resolve().parents[2] / 'amplify.yml').read_text(encoding='utf-8')
    # YAML として読んだ値の全体が文字列の on であること（画面は値の全体を比べる。引用符の無い on は真偽値になる）
    assert yaml.safe_load(text)['env']['variables']['NEXT_PUBLIC_RAG_STREAMING'] == 'on'
    # キーは 1 か所だけ（YAML は同じキーの後の値で黙って上書きする）
    keys = [line for line in text.splitlines() if line.strip().startswith('NEXT_PUBLIC_RAG_STREAMING:')]
    assert len(keys) == 1


def test_amplify_keeps_law_streaming_off():
    """法令モードのストリーミングは、設計の共同確認の合意まで画面でもオフ（設計 10.7 段階 0）。"""
    import re
    from pathlib import Path

    text = (Path(__file__).resolve().parents[2] / 'amplify.yml').read_text(encoding='utf-8')
    values = re.findall(r'^\s*NEXT_PUBLIC_RAG_STREAMING_LAW:\s*"?([^"\s#]*)"?', text, flags=re.MULTILINE)
    assert values in ([], ['off'])


# --- 注記と生成本文の区別（画面の「生成本文の初文字」計測。設計 §6.5） ---

def test_notice_delta_has_kind_and_answer_delta_keeps_its_shape(events_module):
    """kind='notice' は data に kind が付く。種別なし（生成本文）の形は今までどおり {"text": ...}。"""
    written = []
    sink = events_module.ProgressSink(written.append)
    sink.delta('注意書き\n\n', kind='notice')
    sink.delta('生成本文')
    assert written == [
        'event: delta\ndata: {"text":"注意書き\\n\\n","kind":"notice"}\n\n'.encode('utf-8'),
        'event: delta\ndata: {"text":"生成本文"}\n\n'.encode('utf-8'),
    ]


def test_first_answer_delta_ms_ignores_notices(events_module):
    """first_answer_delta_ms は注記では立たず、生成本文で立つ。first_delta_ms は注記で立つ（意味は変えない）。"""
    now = [0.0]
    sink = events_module.ProgressSink(lambda _data: None, clock=lambda: now[0])
    now[0] = 0.5
    sink.delta('注意書き', kind='notice')
    assert sink.first_delta_ms == 500 and sink.first_answer_delta_ms is None
    now[0] = 1.2
    sink.delta('', kind=None)  # 空文字は数えない
    assert sink.first_answer_delta_ms is None
    sink.delta('本文')
    now[0] = 2.0
    sink.delta('続き')
    assert sink.first_delta_ms == 500 and sink.first_answer_delta_ms == 1200
    assert sink.delta_chars == len('注意書き本文続き')


def test_unknown_kind_is_sent_as_answer_text_without_raising(events_module):
    """受け付ける種別は None と notice だけ。ほかは種別なし（生成本文）として扱い、例外は出さない。"""
    written = []
    sink = events_module.ProgressSink(written.append)
    sink.delta('本文', kind='other')
    assert written == ['event: delta\ndata: {"text":"本文"}\n\n'.encode('utf-8')]
    assert sink.first_answer_delta_ms is not None


def test_answer_without_notice_sends_only_untyped_deltas(rag_app, monkeypatch, handler_env):
    """機種を指定した回答は注記が無く、delta はすべて種別なし（今までどおり）。"""
    _pages(monkeypatch, rag_app)
    sink, _, body = _stream(rag_app, filters={'modelType': 'AXIEZ-LINKs'})
    deltas = [data for name, data in sink.events if name == 'delta']
    assert deltas == [{'text': part} for part in PARTS]
    assert body['content'] == ''.join(PARTS)
    assert sink.first_answer_delta_ms == 3


def test_app_delta_calls_use_only_known_kinds(rag_app):
    """app.py の progress.delta の呼び出しは、注記 1 か所（kind='notice'）と生成本文（on_text）だけ。"""
    import inspect
    import re

    source = inspect.getsource(rag_app)
    calls = re.findall(r'progress\.delta\(([^)]*)\)', source)
    assert calls == ["notice_prefix, kind='notice'"]
    assert source.count("'on_text': progress.delta") == 1


def test_stream_request_line_has_first_answer_delta_ms_after_first_delta(
        rag_app, monkeypatch, handler_env, capsys, events_module):
    """本物の ProgressSink で、注記のある回答は firstAnswerDeltaMs >= firstDeltaMs。本文は出さない。"""
    _pages(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'all')
    sink = events_module.ProgressSink(lambda _data: None)
    rag_app.handle_stream_request(_event(), None, sink)
    line = next(json.loads(item) for item in capsys.readouterr().out.splitlines()
                if item.startswith('{') and '"rag_request"' in item)
    assert isinstance(line['firstDeltaMs'], int) and isinstance(line['firstAnswerDeltaMs'], int)
    assert line['firstAnswerDeltaMs'] >= line['firstDeltaMs']
    assert rag_app.MODEL_UNSPECIFIED_NOTICE not in json.dumps(line, ensure_ascii=False)
    assert PARTS[0] not in json.dumps(line, ensure_ascii=False)
