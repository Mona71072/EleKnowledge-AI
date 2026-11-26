"""送信ごとの ID（clientRequestId）を回答の行に保存する（#255。2026-11-25 mona の提案）。

画面は 29 秒の上限（504）や通信の途切れの後、同じ clientRequestId を持つ回答の行だけを
「届いた」とみなす。そのため、回答の行を書くすべての経路（通常の回答・該当なし・聞き返し・
ノウハウだけ）で、同期とストリーミングの両方に付ける必要がある。

確かめること:
- assistant の行にだけ付く（user の行には付けない）。省略したら項目自体を付けない（古い画面との互換）
- 形式の誤り（型・長さ・文字種）は 400 ValidationError で、途中経過も保存も無い
- 認可（userId は JWT から）と行のキーは変えない（clientRequestId はキーに使わない）
Bedrock・DynamoDB は呼ばない（検索・生成を差し替え、テーブルは MagicMock）。
"""
import json
from unittest.mock import MagicMock

import pytest

QUESTION = '合成の質問'
REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'


class Collector:
    """ProgressSink と同じ口。受け取ったイベントを一覧に残す。"""

    def __init__(self):
        self.events = []
        self.first_event_ms = None
        self.first_delta_ms = None

    def emit(self, name, data):
        self.events.append((name, data))

    def delta(self, text):
        if text:
            self.events.append(('delta', {'text': text}))


@pytest.fixture
def table(monkeypatch, rag_app):
    """保存は本物の save_message_to_dynamodb を通し、書き込み先だけを差し替える。"""
    fake = MagicMock()
    monkeypatch.setattr(rag_app, 'chatlogs_table', fake)
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *args, **kwargs: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *args: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *args, **kwargs: None)
    monkeypatch.setattr(rag_app, 'maybe_rewrite_search_query',
                        lambda query, *args, **kwargs: (query, None))
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (False, []))
    monkeypatch.setattr(rag_app.question_model, 'model_from_question', lambda query: None)
    monkeypatch.setattr(rag_app, 'generate_response_with_claude', lambda *args, **kwargs: '合成の回答')
    monkeypatch.setattr(rag_app, 'RAG_STREAMING_AUDIENCE', 'all')
    return fake


def _kb_result():
    return {'score': 0.8, 'content': {'text': '本文'},
            'metadata': {'x-amz-bedrock-kb-source-uri': 's3://kb/SYN-DOC.pdf',
                         'x-amz-bedrock-kb-chunk-id': 'c1',
                         'x-amz-bedrock-kb-document-page-number': 3}}


def _set_kind(monkeypatch, rag_app, kind):
    """回答の種類（通常の回答・該当なし・聞き返し）ごとに、検索と聞き返しの判定を差し替える。"""
    results = [] if kind == 'not_found' else [_kb_result()]
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': list(results),
        '_traceSearch': {'requested': 30, 'returned': len(results), 'afterPostFilter': len(results)}})
    if kind == 'clarify':
        monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (True, ['症状は？']))


def _event(**body):
    payload = {'query': QUESTION, **body}
    return {'body': json.dumps(payload, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'resourcePath': '/rag/query',
                               'authorizer': {'claims': {'sub': 'user-1'}}}}


def _call(rag_app, route, **body):
    """route が 'sync' なら POST /rag/query、'stream' なら POST /rag/query/stream の本体を呼ぶ。"""
    if route == 'stream':
        sink = Collector()
        return rag_app.handle_stream_request(_event(**body), None, sink), sink
    return rag_app.lambda_handler(_event(**body), None), None


def _rows(table):
    items = [call.kwargs['Item'] for call in table.put_item.call_args_list]
    return (next(item for item in items if item['role'] == 'user'),
            next(item for item in items if item['role'] == 'assistant'))


# --- 保存する関数 ---

def test_saved_on_assistant_rows_only(rag_app, table):
    """回答の行にだけ付き、質問の行と省略時には付かない。"""
    rag_app.save_message_to_dynamodb(session_id='s', user_id='u', role='assistant', content='答え',
                                     response_type='pages', client_request_id=REQUEST_ID)
    assert table.put_item.call_args.kwargs['Item']['clientRequestId'] == REQUEST_ID
    rag_app.save_message_to_dynamodb(session_id='s', user_id='u', role='user', content='質問',
                                     client_request_id=REQUEST_ID)
    assert 'clientRequestId' not in table.put_item.call_args.kwargs['Item']
    rag_app.save_message_to_dynamodb(session_id='s', user_id='u', role='assistant', content='答え')
    assert 'clientRequestId' not in table.put_item.call_args.kwargs['Item']


# --- 回答の行を書くすべての経路（同期・ストリーミング × 通常の回答・該当なし・聞き返し） ---

@pytest.mark.parametrize('route', ['sync', 'stream'])
@pytest.mark.parametrize('kind', ['pages', 'not_found', 'clarify'])
def test_every_answer_row_carries_the_request_id(rag_app, monkeypatch, table, route, kind):
    """同期とストリーミングの、どの種類の回答の行にも送信の ID が保存される。"""
    _set_kind(monkeypatch, rag_app, kind)
    response, _ = _call(rag_app, route, clientRequestId=REQUEST_ID)
    assert response['statusCode'] == 200
    assert json.loads(response['body'])['responseType'] == kind
    user, assistant = _rows(table)
    assert assistant['clientRequestId'] == REQUEST_ID
    assert 'clientRequestId' not in user
    # 利用者は JWT のもの。キー（sessionId・messageId）は今までどおりサーバーが決める
    assert assistant['userId'] == user['userId'] == 'user-1'
    assert REQUEST_ID not in (assistant['sessionId'], assistant['messageId'])


@pytest.mark.parametrize('route', ['sync', 'stream'])
def test_omitted_id_keeps_the_old_behaviour(rag_app, monkeypatch, table, route):
    """ID を省略しても今までどおり答えて保存する（古い画面との互換）。"""
    _set_kind(monkeypatch, rag_app, 'pages')
    response, _ = _call(rag_app, route)
    assert response['statusCode'] == 200
    user, assistant = _rows(table)
    assert 'clientRequestId' not in assistant and 'clientRequestId' not in user
    # null も省略と同じ扱い
    table.reset_mock()
    response, _ = _call(rag_app, route, clientRequestId=None)
    assert response['statusCode'] == 200
    assert 'clientRequestId' not in _rows(table)[1]


@pytest.mark.parametrize('route', ['sync', 'stream'])
@pytest.mark.parametrize('bad', [
    123, True, ['x'], {'id': 'x'}, '', 'a', 'a' * 65, 'abc def', 'abc_def', '<script>', 'ａｂｃ', 'abc\n',
    '12345678-abcd', REQUEST_ID.replace('-', ''), REQUEST_ID + '\n', REQUEST_ID + '0', 'g' + REQUEST_ID[1:],
])
def test_malformed_id_is_a_validation_error(rag_app, monkeypatch, table, route, bad):
    """形式の誤り（型・UUID でない形）は 400 ValidationError。途中経過も保存も無い。"""
    _set_kind(monkeypatch, rag_app, 'pages')
    response, sink = _call(rag_app, route, clientRequestId=bad)
    assert response['statusCode'] == 400
    body = json.loads(response['body'])
    assert body['error'] == 'ValidationError'
    assert 'clientRequestId' in body['message']
    assert table.put_item.call_count == 0
    if sink is not None:
        assert sink.events == []


@pytest.mark.parametrize('good', [REQUEST_ID, REQUEST_ID.upper()])
def test_a_uuid_is_accepted_and_saved_as_sent(rag_app, monkeypatch, table, good):
    """UUID は受け付け、送られたままの文字で保存する（画面は自分が送った文字列と比べる）。

    形は、じっくり調べるの API（POST /rag/research）の clientRequestId と同じ UUID にそろえている。
    """
    _set_kind(monkeypatch, rag_app, 'pages')
    response, _ = _call(rag_app, 'sync', clientRequestId=good)
    assert response['statusCode'] == 200
    assert _rows(table)[1]['clientRequestId'] == good
