"""chat-management: 画面で測った回答の表示時間の受け口（POST /chat/client-timing）。

設計 docs/design-2026-11-20-rag-streaming.md §6.5。ブラウザが測った ① 受付の表示・② 生成本文の初文字・
③ 全文の表示までの時間を受け取り、検証を通った値だけを構造化ログに 1 行出す（DynamoDB には書かない）。

確かめること:
- 正常: 200・ログ 1 行・DynamoDB を呼ばない。ログに userId・sessionId・余分なキーが出ない
- 検証: 必須の欠落・型・範囲（bool を整数として通さない）・未知の値は 400 ValidationError。文面に値を入れない
- 認証: 呼び出し元（JWT の sub）が無ければ 401
"""
import json

import pytest

from test_chat_feedback_failures import _event, load_app

ROUTE = '/chat/client-timing'
REQUEST_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
SECRET_SESSION = 'session-secret-123'


def _body(**overrides):
    body = {
        'clientRequestId': REQUEST_ID,
        'transport': 'stream',
        'outcome': 'done',
        'responseType': 'pages',
        'hadNotice': True,
        'httpStartMs': 3,
        'acceptedMs': 420,
        'firstAnswerTextMs': 2150,
        'doneMs': 6400,
    }
    body.update(overrides)
    return body


def _post(mod, body, *, sub='user-42', raw=None):
    event = _event('POST', ROUTE, body=raw if raw is not None else body, sub=sub, groups='user')
    return mod.lambda_handler(event, None)


def _timing_lines(out):
    return [json.loads(line) for line in out.splitlines()
            if line.startswith('{') and '"rag_client_timing"' in line]


def test_valid_timing_is_logged_once_and_returns_200(capsys):
    """正常な本文は 200 で、検証済みの値だけを 1 行ログに出す。DynamoDB は呼ばない。"""
    mod, table = load_app()
    resp = _post(mod, _body())
    assert resp['statusCode'] == 200
    assert json.loads(resp['body']) == {'message': 'Timing recorded'}
    assert resp['headers']['Access-Control-Allow-Origin'] == '*'
    lines = _timing_lines(capsys.readouterr().out)
    assert lines == [{
        'event': 'rag_client_timing', 'schemaVersion': 1,
        'clientRequestId': REQUEST_ID, 'transport': 'stream', 'outcome': 'done',
        'responseType': 'pages', 'hadNotice': True,
        'httpStartMs': 3, 'acceptedMs': 420, 'firstAnswerTextMs': 2150, 'doneMs': 6400,
    }]
    assert table.method_calls == []


def test_optional_fields_default_to_null_and_false(capsys):
    """responseType・各時間は省略で null、hadNotice は省略で false。途中で終わった送信も受け付ける。"""
    mod, _ = load_app()
    body = {'clientRequestId': REQUEST_ID, 'transport': 'stream', 'outcome': 'interrupted'}
    resp = _post(mod, body)
    assert resp['statusCode'] == 200
    line = _timing_lines(capsys.readouterr().out)[0]
    assert line['responseType'] is None and line['hadNotice'] is False
    assert [line[k] for k in ('httpStartMs', 'acceptedMs', 'firstAnswerTextMs', 'doneMs')] == [None] * 4


@pytest.mark.parametrize('outcome', ['done', 'interrupted', 'unconfirmed', 'stopped', 'fallback', 'error'])
@pytest.mark.parametrize('response_type', ['pages', 'clarify', 'not_found', None])
def test_every_outcome_and_response_type_is_accepted(outcome, response_type):
    mod, _ = load_app()
    assert _post(mod, _body(outcome=outcome, responseType=response_type))['statusCode'] == 200


@pytest.mark.parametrize('value', [0, 600000])
def test_boundary_milliseconds_are_accepted(value):
    mod, _ = load_app()
    assert _post(mod, _body(doneMs=value, httpStartMs=value))['statusCode'] == 200


def test_extra_keys_and_identifiers_are_not_logged(capsys):
    """決めた項目以外のキーは無視し、ログにも出さない。userId・sessionId は出さない。"""
    mod, _ = load_app()
    body = _body(sessionId=SECRET_SESSION, userId='spoofed-user', query='秘密の質問文',
                 content='秘密の回答', token='eyJ-secret')
    resp = _post(mod, body, sub='user-42')
    assert resp['statusCode'] == 200
    out = capsys.readouterr().out
    for secret in (SECRET_SESSION, 'spoofed-user', 'user-42', '秘密の質問文', '秘密の回答', 'eyJ-secret'):
        assert secret not in out
    line = _timing_lines(out)[0]
    assert 'sessionId' not in line and 'userId' not in line


@pytest.mark.parametrize('missing', ['clientRequestId', 'transport', 'outcome'])
def test_missing_required_field_is_400(missing, capsys):
    mod, _ = load_app()
    body = _body()
    del body[missing]
    resp = _post(mod, body)
    assert resp['statusCode'] == 400
    payload = json.loads(resp['body'])
    assert payload['error'] == 'ValidationError' and missing in payload['message']
    assert _timing_lines(capsys.readouterr().out) == []


@pytest.mark.parametrize('field, value', [
    ('clientRequestId', 'not-a-uuid'),
    ('clientRequestId', REQUEST_ID + '\n'),
    ('clientRequestId', 123),
    ('transport', 'sync'),
    ('transport', 'STREAM'),
    ('outcome', 'unknown'),
    ('outcome', None),
    ('responseType', 'answer'),
    ('responseType', 1),
    ('hadNotice', 'true'),
    ('hadNotice', 1),
    ('hadNotice', None),
    ('httpStartMs', True),
    ('acceptedMs', False),
    ('firstAnswerTextMs', 1.5),
    ('firstAnswerTextMs', 100.0),
    ('doneMs', -1),
    ('doneMs', 600001),
    ('doneMs', '6400'),
    ('acceptedMs', [1]),
])
def test_invalid_field_is_400_without_echoing_the_value(field, value, capsys):
    """型・範囲・未知の値は 400 ValidationError。文面に受け取った値を入れず、ログ行も出さない。"""
    mod, table = load_app()
    resp = _post(mod, _body(**{field: value}))
    assert resp['statusCode'] == 400
    payload = json.loads(resp['body'])
    assert payload['error'] == 'ValidationError'
    assert field in payload['message']
    if isinstance(value, str) and value:
        assert value.strip() not in payload['message']
    assert _timing_lines(capsys.readouterr().out) == []
    assert table.method_calls == []


@pytest.mark.parametrize('raw', ['not json', '[1, 2]', '"text"', 'null', '123'])
def test_body_that_is_not_a_json_object_is_400(raw):
    mod, _ = load_app()
    resp = _post(mod, None, raw=raw)
    assert resp['statusCode'] == 400
    assert json.loads(resp['body'])['error'] == 'ValidationError'


def test_empty_body_is_400():
    mod, _ = load_app()
    resp = _post(mod, None, raw='')
    assert resp['statusCode'] == 400


def test_unauthenticated_call_is_401_even_with_a_broken_body(capsys):
    """呼び出し元（JWT の sub）が無ければ、本文の検証より先に 401。"""
    mod, _ = load_app()
    for raw in (json.dumps(_body()), 'not json'):
        resp = _post(mod, None, sub='', raw=raw)
        assert resp['statusCode'] == 401
    assert _timing_lines(capsys.readouterr().out) == []


def test_other_routes_keep_their_behaviour_for_a_broken_body():
    """JSON でない本文の扱い（500 に丸める）は、計測の受け口のほかは今までどおり。"""
    mod, _ = load_app()
    resp = mod.lambda_handler(_event('POST', '/chat/suggestions', body='not json', groups='user'), None)
    assert resp['statusCode'] == 500


def test_only_post_is_routed():
    mod, _ = load_app()
    resp = mod.lambda_handler(_event('GET', ROUTE, groups='user'), None)
    assert resp['statusCode'] == 404


def test_route_name_is_known_for_error_logs():
    mod, _ = load_app()
    assert mod._chat_resource('/chat/client-timing') == '/chat/client-timing'
    assert mod._chat_resource('/dev/chat/client-timing/') == '/chat/client-timing'


def test_pattern_matches_the_rag_function(load_rag_module):
    """clientRequestId の正規表現は rag-function と同じ（突き合わせの両側で同じ形を受け付ける）。"""
    mod, _ = load_app()
    telemetry = load_rag_module('rag_telemetry_for_client_timing', 'telemetry.py')
    assert mod.CLIENT_REQUEST_ID_PATTERN.pattern == telemetry.CLIENT_REQUEST_ID_PATTERN.pattern


def test_template_routes_client_timing_to_the_chat_function():
    """SAM: ChatManagementFunction に POST /chat/client-timing（ChatApi。認可・CORS は API の既定）。"""
    from pathlib import Path

    import yaml

    class Loader(yaml.SafeLoader):
        pass

    Loader.add_multi_constructor('!', lambda loader, suffix, node: None)
    path = Path(__file__).resolve().parents[2] / 'infrastructure' / 'sam' / 'phase2-template.yaml'
    template = yaml.load(path.read_text(encoding='utf-8'), Loader=Loader)
    events = template['Resources']['ChatManagementFunction']['Properties']['Events']
    timing = [e['Properties'] for e in events.values() if e['Properties'].get('Path') == ROUTE]
    assert len(timing) == 1 and timing[0]['Method'] == 'POST'
    assert 'Auth' not in timing[0]  # 既定の Cognito オーソライザーを外さない
    # RAG の関数には置かない（利用実績・アラームに計測の呼び出しを混ぜない）
    for name, resource in template['Resources'].items():
        if resource.get('Type') != 'AWS::Serverless::Function' or name == 'ChatManagementFunction':
            continue
        for event in ((resource.get('Properties') or {}).get('Events') or {}).values():
            assert (event.get('Properties') or {}).get('Path') != ROUTE, name
