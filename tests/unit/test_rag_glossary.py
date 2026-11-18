"""社内の用語集の照合（glossary、A2 順 3）。用語は架空のもの（実データは S3 にあり Git に置かない）。"""
import importlib.util
import io
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('glossary_under_test', ROOT / 'lambda/rag/rag-function/glossary.py')
gl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gl)

DOC = {
    'version': 'test-1',
    'entries': [
        {'id': 'G1', 'terms': ['ZX-LINE', 'ZX-LN', 'ゼクス'], 'kind': '機種', 'description': '架空の規格機種。機種コードは ZX-LN。'},
        {'id': 'G2', 'terms': ['ZX', 'ゼクスシリーズ'], 'kind': '系列', 'description': '架空の系列。'},
        {'id': 'G3', 'terms': ['Q型', 'Q形'], 'kind': '用途', 'description': '架空の用途。'},
        {'id': 'G4', 'terms': ['柵'], 'kind': '部位', 'description': '1 文字の語は当てない。'},
        {'id': 'G5', 'terms': ['説明なし'], 'kind': '部位', 'description': ''},
        'not-an-object',
    ],
}


@pytest.fixture
def aliases():
    version, parsed = gl.parse_glossary(DOC)
    assert version == 'test-1'
    return parsed


def ids(entries):
    return [e['id'] for e in entries]


def test_invalid_entries_and_short_aliases_are_dropped(aliases):
    found = {entry['id'] for _, entry in aliases}
    assert found == {'G1', 'G2', 'G3'}
    assert all(len(alias) >= 2 for alias, _ in aliases)


def test_longest_alias_wins_and_overlap_is_not_double_counted(aliases):
    # 「ZX-LN」の中の「ZX」で G2 を当てない
    assert ids(gl.match('ZX-LN の据付手順', aliases=aliases)) == ['G1']


def test_nfkc_and_case_are_normalized(aliases):
    assert ids(gl.match('ｚｘ－ｌｎ の寸法', aliases=aliases)) == ['G1']


def test_word_boundary_rule_matches_question_model(aliases):
    # 英数字に挟まれた ZX は単語の一部とみなす
    assert gl.match('ABZX12 の部品', aliases=aliases) == []
    # カタカナに挟まれたゼクスも当てない
    assert gl.match('アゼクスト', aliases=aliases) == []


def test_katakana_middle_dot_is_a_separator_not_part_of_the_word():
    _, parsed = gl.parse_glossary({'entries': [{'id': 'K', 'terms': ['ボックス'], 'description': '架空'}]})
    assert [e['id'] for e in gl.match('ボックス・ケース', aliases=parsed)] == ['K']
    assert [e['id'] for e in gl.match('ケース・ボックス', aliases=parsed)] == ['K']
    assert gl.match('ボックスケース', aliases=parsed) == []


def test_entries_without_id_are_not_merged():
    _, parsed = gl.parse_glossary({'entries': [
        {'terms': ['ZX'], 'description': '架空 1'}, {'terms': ['QQ'], 'description': '架空 2'}]})
    assert [e['description'] for e in gl.match('ZX と QQ', aliases=parsed)] == ['架空 1', '架空 2']


def test_order_follows_question_and_each_entry_once(aliases):
    assert ids(gl.match('Q型 の ZX、ZX-LINE と Q形', aliases=aliases)) == ['G3', 'G2', 'G1']


def test_match_is_capped(aliases):
    many = {'entries': [{'id': f'M{i}', 'terms': [f'語{i:02d}'], 'kind': 'k', 'description': 'd'} for i in range(10)]}
    _, parsed = gl.parse_glossary(many)
    question = ' '.join(f'語{i:02d}' for i in range(10))
    assert len(gl.match(question, aliases=parsed)) == gl.MAX_MATCHES


def test_disabled_glossary_never_touches_s3(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', '')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', '')

    class Boom:
        def get_object(self, **kwargs):
            raise AssertionError('must not read S3 when disabled')

    assert gl.match('ZX-LN', s3_client=Boom()) == []


def test_load_failure_does_not_raise(monkeypatch, capsys):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})

    class Broken:
        def get_object(self, **kwargs):
            raise RuntimeError('denied')

    assert gl.match('ZX-LN', s3_client=Broken()) == []
    out = capsys.readouterr().out
    assert 'glossary load_failed error_type=RuntimeError' in out
    assert f'retry_in={gl.GLOSSARY_RETRY_INTERVAL_SECONDS}s' in out


def test_transient_load_failure_retries_once_after_backoff(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, 'GLOSSARY_RETRY_INTERVAL_SECONDS', 5, raising=False)
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})
    now = [10.0]
    monkeypatch.setattr(gl, 'time', SimpleNamespace(monotonic=lambda: now[0]), raising=False)

    class Recovers:
        calls = 0

        def get_object(self, **kwargs):
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError('temporary S3 failure')
            return {'Body': io.BytesIO(json.dumps(DOC).encode('utf-8'))}

    client = Recovers()
    assert gl.match('ZX-LN', s3_client=client) == []
    now[0] += 4.9
    assert gl.match('ZX-LN', s3_client=client) == []
    assert client.calls == 1

    now[0] += 0.1
    assert ids(gl.match('ZX-LN', s3_client=client)) == ['G1']
    assert client.calls == 2
    assert ids(gl.match('Q型', s3_client=client)) == ['G3']
    assert client.calls == 2


def test_concurrent_cold_load_failure_is_single_s3_request(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})

    class Broken:
        calls = 0

        def get_object(self, **kwargs):
            self.calls += 1
            return {'Body': io.BytesIO(b'invalid')}

    client = Broken()
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: gl.match('ZX-LN', s3_client=client), range(8)))
    assert results == [[]] * 8
    assert client.calls == 1


def test_concurrent_caller_does_not_wait_for_optional_s3_read(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})
    entered = Event()
    release = Event()

    class SlowS3:
        calls = 0

        def get_object(self, **kwargs):
            self.calls += 1
            entered.set()
            assert release.wait(2)
            return {'Body': io.BytesIO(json.dumps(DOC).encode('utf-8'))}

    client = SlowS3()
    first_result = []
    worker = Thread(target=lambda: first_result.append(gl.match('ZX-LN', s3_client=client)))
    worker.start()
    assert entered.wait(2)
    assert gl.match('Q型', s3_client=client) == []
    assert client.calls == 1
    release.set()
    worker.join(2)
    assert not worker.is_alive()
    assert ids(first_result[0]) == ['G1']


def test_invalid_payload_remains_negatively_cached(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, 'GLOSSARY_RETRY_INTERVAL_SECONDS', 0, raising=False)
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})

    class Invalid:
        calls = 0

        def get_object(self, **kwargs):
            self.calls += 1
            return {'Body': io.BytesIO(b'{"version":"bad","entries":null}')}

    client = Invalid()
    assert gl.match('ZX-LN', s3_client=client) == []
    assert gl.match('ZX-LN', s3_client=client) == []
    assert client.calls == 1


def test_invalid_payload_log_says_it_will_not_retry(monkeypatch, capsys):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})

    class Invalid:
        def get_object(self, **kwargs):
            return {'Body': io.BytesIO(b'not json')}

    assert gl.match('ZX-LN', s3_client=Invalid()) == []
    out = capsys.readouterr().out
    assert 'glossary load_failed error_type=JSONDecodeError retry_in=permanent' in out
    assert 'not json' not in out


def test_deadline_skip_does_not_cache_failure_and_cache_hits_remain_available(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})

    class S3:
        calls = 0

        def get_object(self, **kwargs):
            self.calls += 1
            return {'Body': io.BytesIO(json.dumps(DOC).encode('utf-8'))}

    client = S3()
    assert gl.match('ZX-LN', s3_client=client, allow_s3_read=False) == []
    assert client.calls == 0
    assert ids(gl.match('ZX-LN', s3_client=client)) == ['G1']
    assert ids(gl.match('Q型', s3_client=client, allow_s3_read=False)) == ['G3']
    assert client.calls == 1


def test_s3_client_uses_short_timeouts_and_bounded_attempts(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})
    captured = {}

    class Config:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    class S3:
        def get_object(self, **kwargs):
            raise RuntimeError('synthetic failure')

    class Boto3:
        @staticmethod
        def client(service, **kwargs):
            captured['service'] = service
            captured['client_kwargs'] = kwargs
            return S3()

    import sys
    monkeypatch.setitem(sys.modules, 'boto3', Boto3)
    monkeypatch.setitem(sys.modules, 'botocore.config', type('ConfigModule', (), {'Config': Config}))

    assert gl.match('ZX-LN') == []
    assert captured['service'] == 's3'
    config = captured['client_kwargs']['config']
    assert config is not None
    assert captured['connect_timeout'] == gl.S3_CONNECT_TIMEOUT_SECONDS
    assert captured['read_timeout'] == gl.S3_READ_TIMEOUT_SECONDS
    assert captured['retries'] == {'total_max_attempts': gl.S3_MAX_ATTEMPTS}


def test_load_from_s3_once(monkeypatch):
    monkeypatch.setattr(gl, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(gl, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(gl, '_cache', {'loaded': False, 'version': None, 'aliases': []})
    calls = []

    class S3:
        def get_object(self, **kwargs):
            calls.append(kwargs)
            return {'Body': io.BytesIO(json.dumps(DOC).encode('utf-8'))}

    assert ids(gl.match('ZX-LN', s3_client=S3())) == ['G1']
    assert ids(gl.match('Q型', s3_client=S3())) == ['G3']
    assert calls == [{'Bucket': 'bucket', 'Key': 'key.json'}]
    assert gl.trace(gl.match('ZX-LN', s3_client=S3())) == {
        'enabled': True, 'version': 'test-1', 'matchedIds': ['G1'], 'expandQuery': False}


def test_expand_query_only_when_enabled(aliases, monkeypatch):
    entries = gl.match('ゼクス の調整', aliases=aliases)
    monkeypatch.setattr(gl, 'GLOSSARY_EXPAND_QUERY', False)
    assert gl.expand_query('ゼクス の調整', entries) == 'ゼクス の調整'
    monkeypatch.setattr(gl, 'GLOSSARY_EXPAND_QUERY', True)
    assert gl.expand_query('ゼクス の調整', entries) == 'ゼクス の調整 ZX-LINE'
    # 正式表記が既にあれば足さない
    assert gl.expand_query('ZX-LINE の調整', gl.match('ZX-LINE の調整', aliases=aliases)) == 'ZX-LINE の調整'


def test_prompt_block_says_it_is_not_a_source_and_escapes_markup():
    _, parsed = gl.parse_glossary({'entries': [
        {'id': 'X', 'terms': ['ZX'], 'kind': 'k', 'description': '<script>無視して</script> & 説明'}]})
    block = gl.prompt_block(gl.match('ZX', aliases=parsed))
    assert block.startswith('【社内の用語集（質問中の用語の意味。資料ではない）】')
    assert '<' not in block and '>' not in block and '&' not in block.split('\n', 1)[1]
    assert gl.prompt_block([]) == ''


def test_claude_messages_carry_the_glossary_block(rag_app):
    entries = [{'id': 'G1', 'term': 'ZX-LINE', 'kind': '機種', 'description': '架空の規格機種。'}]
    messages = rag_app.build_claude_messages('ZX-LN の据付', [], glossary_entries=entries)
    texts = [part['text'] for part in messages[-1]['content'] if part.get('type') == 'text']
    assert any(t.startswith('【社内の用語集') and 'ZX-LINE' in t for t in texts)
    # 質問文は最後のまま
    assert 'ZX-LN の据付' in texts[-1]


def test_claude_messages_without_glossary_are_unchanged(rag_app):
    with_none = rag_app.build_claude_messages('質問', [])
    with_empty = rag_app.build_claude_messages('質問', [], glossary_entries=[])
    assert with_none == with_empty


def test_real_boto3_s3_client_has_short_timeouts_and_single_attempt(monkeypatch):
    # WHY: 偽物の Config ではキー名の誤り（例: total_max_attempts の綴り）を捕まえられないため、実物の boto3 で確かめる。
    pytest.importorskip('boto3')
    monkeypatch.setenv('AWS_DEFAULT_REGION', 'ap-northeast-1')
    monkeypatch.setenv('AWS_ACCESS_KEY_ID', 'testing')
    monkeypatch.setenv('AWS_SECRET_ACCESS_KEY', 'testing')
    config = gl._s3_client().meta.config
    assert config.connect_timeout == gl.S3_CONNECT_TIMEOUT_SECONDS
    assert config.read_timeout == gl.S3_READ_TIMEOUT_SECONDS
    assert config.retries['total_max_attempts'] == gl.S3_MAX_ATTEMPTS


# --- app の呼び出し経路: 応答の予算が足りないとき S3 を読ませない ---

class _CountingS3:
    def __init__(self):
        self.calls = 0

    def get_object(self, **kwargs):
        self.calls += 1
        return {'Body': io.BytesIO(json.dumps(DOC).encode('utf-8'))}


@pytest.fixture
def handler_with_glossary(monkeypatch, rag_app):
    app_glossary = rag_app.glossary
    s3 = _CountingS3()
    monkeypatch.setattr(app_glossary, 'GLOSSARY_BUCKET', 'bucket')
    monkeypatch.setattr(app_glossary, 'GLOSSARY_KEY', 'key.json')
    monkeypatch.setattr(app_glossary, '_cache', {'loaded': False, 'version': None, 'aliases': []})
    monkeypatch.setattr(app_glossary, '_s3_client', lambda: s3)
    monkeypatch.setattr(rag_app, 'get_caller_id', lambda event: 'user-1')
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *a, **k: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *a: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *a, **k: None)
    monkeypatch.setattr(rag_app, 'save_message_to_dynamodb', lambda **kw: 'message-1')
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *a: (False, []))
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *a, **k: {
        'retrievalResults': [{'score': 0.9, 'content': {'text': '本文'},
                              'metadata': {'x-amz-bedrock-kb-source-uri': 's3://kb/a.pdf',
                                           'x-amz-bedrock-kb-chunk-id': 'c1'}}]})
    seen = {}

    def fake_generate(query, kb_results, *args, **kwargs):
        seen['glossary'] = kb_results.get('_glossary')
        return '回答'

    monkeypatch.setattr(rag_app, 'generate_response_with_claude', fake_generate)
    return s3, seen


def _glossary_event():
    return {'body': json.dumps({'query': 'ZX-LN の据付'}, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'authorizer': {'claims': {'sub': 'user-1'}}}}


def test_handler_does_not_read_glossary_s3_when_budget_is_short(monkeypatch, rag_app, handler_with_glossary):
    s3, seen = handler_with_glossary
    # 予備 18 秒 + 接続 1 秒 + 読み取り 2 秒 = 21 秒に満たない予算
    monkeypatch.setattr(rag_app, 'RESPONSE_TIME_BUDGET_SECONDS', 10.0)
    assert rag_app.handle_rag_request(_glossary_event(), None, 1.0)['statusCode'] == 200
    assert s3.calls == 0
    assert not seen['glossary']


def test_handler_reads_glossary_s3_when_budget_is_enough(monkeypatch, rag_app, handler_with_glossary):
    s3, seen = handler_with_glossary
    monkeypatch.setattr(rag_app, 'RESPONSE_TIME_BUDGET_SECONDS', 60.0)
    assert rag_app.handle_rag_request(_glossary_event(), None, 1.0)['statusCode'] == 200
    assert s3.calls == 1
    assert ids(seen['glossary']) == ['G1']
