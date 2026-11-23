"""候補の由来（intakeKind・originRef）と、決定の由来（source）の契約テスト（すべて合成データ）。

確かめること:
- 未回答由来（not_found / feedback_bad）は originRef が 64 桁の SHA-256 16 進のときだけ受け付ける
- 由来が無い既存の投稿は manual として残り、由来の無い古い記録も読める
- 同じ originRef に由来を変えて再送すると競合になる
- 作業版保存・却下の台帳行に source（ai_proposal / manual）が残り、版の本体には入らない
"""
import hashlib
import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('common_local', ROOT / 'scripts/knowledge/run-common-knowledge-local.py')
local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(local)
from storage import LocalCanonical, LocalWork, Store, digest  # noqa: E402
from service import Service  # noqa: E402

SYNTHETIC_MESSAGE_ID = 'synthetic-message-0042'
ORIGIN = hashlib.sha256(SYNTHETIC_MESSAGE_ID.encode('utf-8')).hexdigest()


@pytest.fixture
def env(tmp_path):
    now = [1800000000]
    policy = local.synthetic_policy(now[0])
    store = Store(tmp_path / 'ledger.sqlite3')
    work = LocalWork(Store(tmp_path / 'work.sqlite3'))
    canonical = LocalCanonical(Store(tmp_path / 'canonical.sqlite3'))
    return Service(store, work, canonical, policy, enabled=True, clock=lambda: now[0]), now


def claims(actor):
    return local.synthetic_claims('Bearer synthetic-' + actor)


def call(service, actor, method, path, body=None, revision=None, key=None):
    headers = {}
    if revision is not None:
        headers['If-Match'] = str(revision)
    if key is not None:
        headers['Idempotency-Key'] = key
    result = local.api.handle({'httpMethod': method, 'path': '/knowledge/' + path,
        'headers': headers, 'body': json.dumps(body or {}), 'queryStringParameters': None,
        'requestContext': {'authorizer': {'claims': claims(actor)}}}, service)
    return result['statusCode'], json.loads(result['body'])


def contribution(origin_id=ORIGIN, candidate_type='request', **extra):
    value = {'candidateType': candidate_type, 'originRef': {'id': origin_id, 'revision': 1},
             'summary': '合成の質問要約', 'context': '合成の最小文脈。原資料ではない。',
             'domain': 'synthetic', 'audience': 'synthetic', 'permissionId': 'synthetic-sharing', **extra}
    value['confirmedHash'] = digest(value)
    return value


def stored(service, identifier):
    with service.store.transaction() as db:
        return Store.get(db, 'candidate', identifier)


def events(service):
    with service.store.transaction() as db:
        return Store.items(db, 'event')


def test_unanswered_intake_is_stored_with_its_kind_and_origin(env):
    service, _ = env
    status, created = call(service, 'contributor', 'POST', 'contributions',
                           contribution(intakeKind='not_found'), key='origin-1')
    assert status == 201, created
    row = stored(service, created['candidateId'])
    assert row['intakeKind'] == 'not_found'
    assert row['originRef'] == {'id': ORIGIN, 'revision': 1}
    assert row['candidateType'] == 'request'


def test_feedback_bad_intake_is_accepted_with_a_64_hex_origin(env):
    service, _ = env
    status, created = call(service, 'contributor', 'POST', 'contributions',
                           contribution(intakeKind='feedback_bad'), key='origin-2')
    assert status == 201, created
    assert stored(service, created['candidateId'])['intakeKind'] == 'feedback_bad'


def test_submission_without_intake_is_recorded_as_manual(env):
    service, _ = env
    status, created = call(service, 'contributor', 'POST', 'contributions', _manual_body(), key='manual-1')
    assert status == 201, created
    assert stored(service, created['candidateId'])['intakeKind'] == 'manual'


def _manual_body():
    value = {'candidateType': 'unknown_term', 'originRef': {'id': 'ui-unknown_term-abc', 'revision': 1},
             'summary': '合成の用語Z', 'context': '合成の最小文脈。原資料ではない。', 'term': '用語Z',
             'domain': 'synthetic', 'audience': 'synthetic', 'permissionId': 'synthetic-sharing'}
    value['confirmedHash'] = digest(value)
    return value


@pytest.mark.parametrize('intake', ['saved_answer', 'NOT_FOUND', '', None, 1])
def test_unknown_or_malformed_intake_kind_is_rejected(env, intake):
    service, _ = env
    status, body = call(service, 'contributor', 'POST', 'contributions',
                        contribution(intakeKind=intake), key='bad-intake')
    assert status == 400, body


@pytest.mark.parametrize('origin_id', [SYNTHETIC_MESSAGE_ID, ORIGIN.upper(), ORIGIN[:63], ORIGIN + '0'])
def test_unanswered_intake_requires_a_sha256_hex_origin(env, origin_id):
    service, _ = env
    status, body = call(service, 'contributor', 'POST', 'contributions',
                        contribution(origin_id=origin_id, intakeKind='not_found'), key='raw-id')
    assert status == 400, body


@pytest.mark.parametrize('candidate_type', ['field_report', 'correction', 'unknown_term'])
def test_unanswered_intake_must_be_a_request_candidate(env, candidate_type):
    service, _ = env
    extra = {'term': '用語Z'} if candidate_type == 'unknown_term' else {}
    status, body = call(service, 'contributor', 'POST', 'contributions',
                        contribution(candidate_type=candidate_type, intakeKind='not_found', **extra), key='type')
    assert status == 400, body


def test_changing_intake_on_the_same_origin_is_a_conflict(env):
    service, _ = env
    assert call(service, 'contributor', 'POST', 'contributions',
                contribution(intakeKind='not_found'), key='same')[0] == 201
    status, body = call(service, 'contributor', 'POST', 'contributions',
                        contribution(intakeKind='feedback_bad'), key='same')
    assert status == 409, body


def test_legacy_candidate_without_intake_still_loads(env):
    service, _ = env
    status, created = call(service, 'contributor', 'POST', 'contributions', _manual_body(), key='legacy')
    assert status == 201
    row = stored(service, created['candidateId'])
    row.pop('intakeKind', None)
    with service.store.transaction() as db:
        Store.put(db, 'candidate', created['candidateId'], row)
    status, detail = call(service, 'contributor', 'GET', 'contributions/' + created['candidateId'])
    assert status == 200 and detail['state'] == 'unconfirmed'
    assert 'intakeKind' not in stored(service, created['candidateId'])


def _candidate_in_review(service, key):
    status, created = call(service, 'contributor', 'POST', 'contributions',
                           contribution(intakeKind='not_found'), key=key)
    assert status == 201, created
    identifier = created['candidateId']
    status, moved = call(service, 'editor', 'PATCH', 'contributions/' + identifier,
                         {'state': 'in_review', 'reason': '確認開始'}, 1, 'receive-' + key)
    assert status == 200, moved
    return identifier, moved['candidateRevision']


def test_rejection_records_the_decision_source_in_the_ledger(env):
    service, _ = env
    identifier, revision = _candidate_in_review(service, 'reject-ai')
    status, body = call(service, 'editor', 'PATCH', 'contributions/' + identifier,
                        {'state': 'rejected', 'reason': 'AI案は根拠不足', 'source': 'ai_proposal'},
                        revision, 'reject-ai-key')
    assert status == 200, body
    # 台帳の行は操作 ID 順で返るため、時刻ではなく理由の文で対象の行を選ぶ。
    rows = [row for row in events(service) if row.get('reason') == 'AI案は根拠不足']
    assert len(rows) == 1 and rows[0]['role'] == 'edit'
    assert rows[0]['source'] == 'ai_proposal'


def test_rejection_without_source_has_no_source_key_in_the_ledger(env):
    service, _ = env
    identifier, revision = _candidate_in_review(service, 'reject-manual')
    status, _ = call(service, 'editor', 'PATCH', 'contributions/' + identifier,
                     {'state': 'rejected', 'reason': '手作業で却下'}, revision, 'reject-manual-key')
    assert status == 200
    rows = [row for row in events(service) if row.get('reason') == '手作業で却下']
    assert len(rows) == 1 and 'source' not in rows[0]


def test_source_outside_the_two_values_is_rejected_and_not_stored(env):
    service, _ = env
    identifier, revision = _candidate_in_review(service, 'reject-bad')
    status, body = call(service, 'editor', 'PATCH', 'contributions/' + identifier,
                        {'state': 'rejected', 'reason': '理由', 'source': 'robot'}, revision, 'reject-bad-key')
    assert status == 400, body
    assert not [row for row in events(service) if row.get('source') == 'robot']


def test_source_is_not_part_of_the_version_it_is_saved_with(env):
    service, now = env
    identifier, _ = _candidate_in_review(service, 'draft-source')
    draft = {'candidateId': identifier, 'candidateRevision': 2, 'kind': 'term_foundation',
             'markdown': '# 合成の用語Z\n\n架空機種Aの改訂1だけに適用する説明。\n',
             'applicability': '架空機種A・改訂1。他の機種には適用しない。',
             'sourceRefs': [{'id': 'SYN-ORIGINAL', 'version': '1', 'locator': 'p.1', 'sha256': 'a' * 64,
                             'claimType': 'source_verified', 'verified': True}],
             'domain': 'synthetic', 'audience': 'synthetic', 'expiresAt': now[0] + 3600, 'unknowns': [],
             'source': 'ai_proposal'}
    status, saved = call(service, 'editor', 'PUT', 'cards/KH-SYN-A/draft', draft, 0, 'draft-source-key')
    assert status == 200, saved
    with service.store.transaction() as db:
        card = Store.get(db, 'card', 'KH-SYN-A')
    assert 'source' not in card['versions']['1']
    ledger = [row for row in events(service) if row.get('source') == 'ai_proposal']
    assert len(ledger) == 1 and ledger[0]['role'] == 'edit'
    assert 'markdown' not in json.dumps(ledger[0], ensure_ascii=False)
    assert json.dumps(ledger[0], ensure_ascii=False).count('合成の用語Z') == 0
