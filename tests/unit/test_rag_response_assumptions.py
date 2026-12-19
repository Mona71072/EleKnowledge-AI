"""通常モードの応答に足した assumptions（いまの前提）・omitNotices・notFound（探した範囲）。

- 指定なし（omitNotices なし・false）の本文は、見つからない時の定型文の言い換え以外は今までどおり
- assumptions.notes は omitNotices の有無にかかわらず同じ
- 先輩チャット（includeKnowhow）の応答の形は変えない
Bedrock・DynamoDB は呼ばない（検索・生成・保存を差し替える）。
"""
import json

import pytest

UNSPECIFIED_NOTICE = (
    '※機種未指定のため、一般資料・取扱機種スコープ内の候補を含みます。'
    '特定機種の事実としては断定しないでください。'
)
NEW_NOT_FOUND = (
    '条件に合う資料が十分に見つかりませんでした。\n'
    '言い方を変えるか、資料の名前・機種・作業の場面などの手がかりを足して、もう一度質問してください。\n'
    '（見当違いの回答で埋めないため、ここでは断定しません）'
)
CATEGORY_LINE = '資料カテゴリの絞り込みを外すと見つかることがあります。'
QUESTION = '秘密の質問文ABC'
DOC_NAME = 'SECRET-DOC-123.pdf'


@pytest.fixture(scope='module')
def assumptions_module(load_rag_module):
    return load_rag_module('rag_response_assumptions_test', 'response_assumptions.py')


@pytest.fixture
def handler_env(monkeypatch, rag_app):
    saved = []
    monkeypatch.setattr(rag_app, 'get_caller_id', lambda event: 'user-1')
    monkeypatch.setattr(rag_app, 'get_chat_history', lambda *args, **kwargs: [])
    monkeypatch.setattr(rag_app, 'enqueue_session_title', lambda *args: None)
    monkeypatch.setattr(rag_app.telemetry, 'stamp_reformulation', lambda *args, **kwargs: None)
    monkeypatch.setattr(rag_app, 'save_message_to_dynamodb',
                        lambda **kwargs: saved.append(kwargs) or f'message-{len(saved)}')
    monkeypatch.setattr(rag_app, 'maybe_rewrite_search_query',
                        lambda query, *args, **kwargs: (query, None))
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (False, []))
    # 質問から機種を読まない（読ませるテストだけ差し替える）
    monkeypatch.setattr(rag_app.question_model, 'model_from_question', lambda query: None)
    return saved


def _kb_result(score=0.8, text='本文', uri=f's3://kb/{DOC_NAME}'):
    return {'score': score, 'content': {'text': text},
            'metadata': {'x-amz-bedrock-kb-source-uri': uri,
                         'x-amz-bedrock-kb-chunk-id': 'c1', 'x-amz-bedrock-kb-document-page-number': 3}}


def _event(**body):
    payload = {'query': QUESTION, **body}
    return {'body': json.dumps(payload, ensure_ascii=False), 'httpMethod': 'POST',
            'requestContext': {'requestId': 'api-req', 'authorizer': {'claims': {'sub': 'user-1'}}}}


def _call(rag_app, **body):
    response = rag_app.handle_rag_request(_event(**body), None, 1.0)
    return response, json.loads(response['body'])


def _pages(monkeypatch, rag_app, answer='回答'):
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': [_kb_result()],
        '_traceSearch': {'requested': 30, 'returned': 1, 'afterPostFilter': 1}})
    monkeypatch.setattr(rag_app, 'generate_response_with_claude', lambda *args, **kwargs: answer)


def _not_found(monkeypatch, rag_app, results, trace):
    monkeypatch.setattr(rag_app, 'retrieve_for_normal_query', lambda *args, **kwargs: {
        'retrievalResults': list(results), '_traceSearch': dict(trace)})


def _from_question(monkeypatch, rag_app, model='AXIEZ-LINKs'):
    monkeypatch.setattr(rag_app.question_model, 'model_from_question', lambda query: model)
    return model


# --- assumptions: 機種の出どころ 3 種と notes ---

def test_pages_without_model_is_source_none_with_model_unspecified(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    response, body = _call(rag_app)
    assert response['statusCode'] == 200
    assert body['assumptions'] == {
        'model': {'value': None, 'source': 'none'}, 'categories': [], 'notes': ['model_unspecified']}
    # 指定なしは今までどおり（変更前と同じ組み立て）
    assert body['content'] == UNSPECIFIED_NOTICE + '\n\n' + '回答'
    assert 'notFound' not in body


def test_pages_with_selected_model_has_no_notes(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    _, body = _call(rag_app, filters={'modelType': 'AXIEZ', 'category': 'std'})
    assert body['assumptions'] == {
        'model': {'value': 'AXIEZ', 'source': 'selected'}, 'categories': ['std'], 'notes': []}
    assert body['content'] == '回答'
    assert body['modelFromQuestion'] is None


def test_pages_with_model_from_question(rag_app, monkeypatch, handler_env):
    model = _from_question(monkeypatch, rag_app)
    _pages(monkeypatch, rag_app)
    _, body = _call(rag_app)
    assert body['assumptions']['model'] == {'value': model, 'source': 'question'}
    assert body['assumptions']['model']['value'] == body['modelFromQuestion']
    assert body['assumptions']['notes'] == ['model_from_question']
    assert body['content'] == rag_app.question_model.notice(model) + '\n\n' + '回答'


def test_categories_are_normalized_stable_keys(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    _, body = _call(rag_app, filters={'category': ['std', 'unknown', 'std', 'drawing']})
    assert body['assumptions']['categories'] == ['std', 'drawing']
    # mode=spec は本命カテゴリへの正規化後の値
    _, body = _call(rag_app, mode='spec')
    assert body['assumptions']['categories'] == ['spec', 'tech_info', 'std']


def test_clarify_has_assumptions_and_keeps_notice(rag_app, monkeypatch, handler_env):
    model = _from_question(monkeypatch, rag_app)
    monkeypatch.setattr(rag_app, 'needs_clarify', lambda *args: (True, ['症状は？']))
    _, body = _call(rag_app)
    assert body['responseType'] == 'clarify'
    assert body['assumptions']['notes'] == ['model_from_question']
    assert body['content'] == (rag_app.question_model.notice(model) + '\n\n'
                               + rag_app.build_clarify_content(['症状は？']))
    _, omitted = _call(rag_app, omitNotices=True)
    assert omitted['content'] == rag_app.build_clarify_content(['症状は？'])
    assert omitted['assumptions'] == body['assumptions']


# --- omitNotices ---

@pytest.mark.parametrize('flag', [None, False])
def test_omit_notices_absent_or_false_keeps_current_content(rag_app, monkeypatch, handler_env, flag):
    _pages(monkeypatch, rag_app)
    extra = {} if flag is None else {'omitNotices': flag}
    _, body = _call(rag_app, **extra)
    assert body['content'] == UNSPECIFIED_NOTICE + '\n\n' + '回答'
    assert handler_env[-1]['content'] == body['content']


def test_omit_notices_true_drops_notice_from_content_and_chatlog(rag_app, monkeypatch, handler_env):
    _pages(monkeypatch, rag_app)
    _, default = _call(rag_app)
    _, omitted = _call(rag_app, omitNotices=True)
    assert omitted['content'] == '回答'
    assert handler_env[-1]['content'] == '回答'
    assert omitted['assumptions'] == default['assumptions']
    assert omitted['assumptions']['notes'] == ['model_unspecified']
    # chatlogs には小さな assumptions だけを残す（文面は持たない）
    assert handler_env[-1]['assumptions'] == omitted['assumptions']
    assert 'assumptions' not in handler_env[-2]


def test_omit_notices_true_with_model_from_question(rag_app, monkeypatch, handler_env):
    _from_question(monkeypatch, rag_app)
    _pages(monkeypatch, rag_app)
    _, body = _call(rag_app, omitNotices=True)
    assert body['content'] == '回答'
    assert body['assumptions']['notes'] == ['model_from_question']


@pytest.mark.parametrize('value', ['true', 1, 0, None, [], {}])
def test_omit_notices_must_be_boolean(rag_app, handler_env, value):
    response, body = _call(rag_app, omitNotices=value)
    assert response['statusCode'] == 400
    assert body == {'error': 'ValidationError', 'message': 'omitNotices must be a boolean'}
    assert handler_env == []


# --- notFound ---

def test_not_found_weak_reason_and_counts(rag_app, monkeypatch, handler_env):
    _not_found(monkeypatch, rag_app, [_kb_result(score=0.1)],
               {'requested': 30, 'returned': 12, 'afterPostFilter': 4})
    _, body = _call(rag_app)
    assert body['responseType'] == 'not_found'
    assert body['notFound'] == {
        'searched': {'requested': 30, 'returned': 12, 'afterFilter': 4}, 'reason': 'weak'}
    # 数は検索トレースの searchAttempts と同じ
    attempt = handler_env[-1]['retrieval_trace']['searchAttempts'][0]
    assert (attempt['requested'], attempt['returned'], attempt['afterPostFilter']) == (30, 12, 4)
    assert body['content'] == NEW_NOT_FOUND
    assert body['assumptions'] == {
        'model': {'value': None, 'source': 'none'}, 'categories': [], 'notes': []}


def test_not_found_filtered_out(rag_app, monkeypatch, handler_env):
    _not_found(monkeypatch, rag_app, [], {'requested': 30, 'returned': 12, 'afterPostFilter': 0})
    _, body = _call(rag_app)
    assert body['notFound'] == {
        'searched': {'requested': 30, 'returned': 12, 'afterFilter': 0}, 'reason': 'filtered_out'}


def test_not_found_no_results_with_category_line(rag_app, monkeypatch, handler_env):
    _not_found(monkeypatch, rag_app, [], {'requested': 30, 'returned': 0, 'afterPostFilter': 0})
    _, body = _call(rag_app, filters={'category': 'std'})
    assert body['notFound']['reason'] == 'no_results'
    assert body['content'] == NEW_NOT_FOUND + '\n' + CATEGORY_LINE
    assert body['assumptions']['categories'] == ['std']


def test_not_found_sums_both_attempts_when_abbreviation_retried(rag_app, monkeypatch, handler_env):
    monkeypatch.setattr(rag_app, 'expand_query_abbreviations', lambda text: text + ' 展開')
    _not_found(monkeypatch, rag_app, [], {'requested': 30, 'returned': 5, 'afterPostFilter': 0})
    _, body = _call(rag_app)
    attempts = handler_env[-1]['retrieval_trace']['searchAttempts']
    assert [a['stage'] for a in attempts] == ['initial', 'abbreviation_expansion']
    assert body['notFound'] == {
        'searched': {'requested': 60, 'returned': 10, 'afterFilter': 0}, 'reason': 'filtered_out'}


def test_not_found_with_model_from_question_and_omit(rag_app, monkeypatch, handler_env):
    model = _from_question(monkeypatch, rag_app)
    _not_found(monkeypatch, rag_app, [], {'requested': 30, 'returned': 0, 'afterPostFilter': 0})
    _, body = _call(rag_app)
    assert body['content'] == rag_app.question_model.notice(model) + '\n\n' + NEW_NOT_FOUND
    assert body['assumptions']['notes'] == ['model_from_question']
    _, omitted = _call(rag_app, omitNotices=True)
    assert omitted['content'] == NEW_NOT_FOUND
    assert handler_env[-1]['content'] == NEW_NOT_FOUND
    assert omitted['assumptions'] == body['assumptions']


def test_not_found_body_has_no_question_or_document_name(rag_app, monkeypatch, handler_env):
    _not_found(monkeypatch, rag_app, [_kb_result(score=0.1)],
               {'requested': 30, 'returned': 1, 'afterPostFilter': 1})
    _, body = _call(rag_app)
    text = json.dumps({'notFound': body['notFound'], 'assumptions': body['assumptions']},
                      ensure_ascii=False)
    assert QUESTION not in text and DOC_NAME not in text


def test_build_not_found_unit(assumptions_module):
    build = assumptions_module.build_not_found
    assert build([], [])['reason'] == 'no_results'
    assert build([], [{'score': 0.1}]) == {
        'searched': {'requested': None, 'returned': None, 'afterFilter': None}, 'reason': 'weak'}
    assert build([{'requested': 30, 'returned': 3, 'afterPostFilter': 0}], [])['reason'] == 'filtered_out'
    assert build([{'requested': 30, 'returned': 0, 'afterPostFilter': 0}], [])['reason'] == 'no_results'
    # bool は数として数えない
    assert build([{'requested': True}], [])['searched']['requested'] is None


def test_note_values_are_documented(assumptions_module):
    for value in assumptions_module.NOTE_VALUES + ('no_results', 'filtered_out', 'weak',
                                                   'selected', 'question', 'none'):
        assert value in assumptions_module.__doc__


# --- 定型文とパリティ ---

def test_not_found_copy_is_generic(rag_app, load_rag_module):
    policy = load_rag_module('rag_query_policy_new', 'query_policy.py')
    for module in (rag_app, policy):
        assert module.build_not_found_content({}) == NEW_NOT_FOUND
        assert module.build_not_found_content({'category': 'std'}) == NEW_NOT_FOUND + '\n' + CATEGORY_LINE
        assert '症状' not in module.build_not_found_content({})


# --- 先輩チャットは形を変えない・ログに質問文や資料名を出さない ---

def test_senpai_knowhow_only_response_unchanged(rag_app, monkeypatch, handler_env):
    monkeypatch.setattr(rag_app, 'ENVIRONMENT', 'dev')
    monkeypatch.setattr(rag_app, 'KNOWHOW_ENABLED', True)
    monkeypatch.setattr(rag_app, 'is_admin_caller', lambda event: True)
    monkeypatch.setattr(rag_app, 'KNOWHOW_INDEX_BUCKET', 'private-index')
    monkeypatch.setattr(rag_app, 'load_index', lambda **kwargs: {})
    monkeypatch.setattr(rag_app, 'search_index', lambda *args, **kwargs: {
        'status': 'not_found', 'indexVersion': 'v1', 'matches': []})
    monkeypatch.setattr(rag_app, 'confirm_published', lambda matches: [])
    monkeypatch.setattr(rag_app, 'derive_kb_hints', lambda matches: [])
    monkeypatch.setattr(rag_app.knowhow_answer, 'answer',
                        lambda *args: ('not_found', 'ノウハウなし'))
    model = _from_question(monkeypatch, rag_app)
    _, body = _call(rag_app, includeKnowhow=True, knowhowOnly=True, omitNotices=True)
    assert 'assumptions' not in body and 'notFound' not in body
    # 先輩チャットは omitNotices の対象外（注記は今までどおり本文に入る）
    assert body['content'] == rag_app.question_model.notice(model) + '\n' + 'ノウハウなし'
    assert 'assumptions' not in handler_env[-1] or handler_env[-1].get('assumptions') is None


def test_logs_do_not_contain_question_or_document_name(rag_app, monkeypatch, handler_env, capsys):
    _not_found(monkeypatch, rag_app, [_kb_result(score=0.1)],
               {'requested': 30, 'returned': 1, 'afterPostFilter': 1})
    rag_app.lambda_handler(_event(omitNotices=True), None)
    _pages(monkeypatch, rag_app, answer='秘密の回答XYZ')
    rag_app.lambda_handler(_event(omitNotices=True), None)
    out = capsys.readouterr()
    for secret in (QUESTION, DOC_NAME, '秘密の回答XYZ'):
        assert secret not in out.out and secret not in out.err
