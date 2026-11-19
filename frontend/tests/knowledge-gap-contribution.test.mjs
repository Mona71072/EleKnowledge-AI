import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inputHash } from '../src/lib/common-knowledge.mjs';
import {
  buildGapContribution, buildGapContributionBody, sharingFromGrant,
} from '../src/lib/knowledge-gap-contribution.mjs';
import { consumeKnowledgeGapRequest, storeKnowledgeGapRequest } from '../src/lib/knowledge-gap-request.mjs';

const ORIGIN = 'b'.repeat(64);
const SHARING = { domain: 'synthetic', audience: 'synthetic', permissionId: 'synthetic-sharing' };
const intake = { intakeKind: 'not_found', originRef: ORIGIN };

function storage(initial = null) {
  const values = new Map(initial === null ? [] : [['knowledge-gap-request', initial]]);
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, next) { values.set(key, next); },
    removeItem(key) { values.delete(key); },
    value: () => values.get('knowledge-gap-request') ?? null,
  };
}

test('builds a request-type candidate with the marker origin, the typed text and no question or message id', () => {
  const body = buildGapContributionBody({ intake, summary: '  合成の用語Z  ', context: ' 架空機種Aの確認 ', sharing: SHARING });
  assert.deepEqual(body, {
    candidateType: 'request',
    originRef: { id: ORIGIN, revision: 1 },
    intakeKind: 'not_found',
    summary: '合成の用語Z',
    context: '架空機種Aの確認',
    domain: 'synthetic',
    audience: 'synthetic',
    permissionId: 'synthetic-sharing',
  });
  assert.doesNotMatch(JSON.stringify(body), /messageId|question|userId|sessionId/iu);
});

test('confirmed hash is the same canonical hash the server recomputes over the body', async () => {
  const signed = await buildGapContribution({ intake, summary: '要約', context: '文脈', sharing: SHARING });
  const { confirmedHash, ...unsigned } = signed;
  assert.equal(confirmedHash, await inputHash(unsigned));
  const changed = await buildGapContribution({ intake, summary: '要約', context: '別の文脈', sharing: SHARING });
  assert.notEqual(changed.confirmedHash, confirmedHash);
});

test('accepts feedback_bad origins and refuses manual, missing, or non-hash intake', () => {
  assert.equal(buildGapContributionBody({ intake: { intakeKind: 'feedback_bad', originRef: ORIGIN }, summary: 'a', context: 'b', sharing: SHARING }).intakeKind, 'feedback_bad');
  for (const bad of [{ intakeKind: 'manual', originRef: ORIGIN }, { intakeKind: 'not_found' }, { intakeKind: 'not_found', originRef: 'message-42' }, null, undefined]) {
    assert.throws(() => buildGapContributionBody({ intake: bad, summary: 'a', context: 'b', sharing: SHARING }), TypeError, String(bad?.intakeKind));
  }
});

test('refuses empty and oversized text, counting characters rather than bytes', () => {
  assert.throws(() => buildGapContributionBody({ intake, summary: '   ', context: 'b', sharing: SHARING }), /要約/u);
  assert.throws(() => buildGapContributionBody({ intake, summary: 'a'.repeat(201), context: 'b', sharing: SHARING }), /要約/u);
  assert.throws(() => buildGapContributionBody({ intake, summary: 'a', context: '', sharing: SHARING }), /文脈/u);
  assert.throws(() => buildGapContributionBody({ intake, summary: 'a', context: '字'.repeat(2001), sharing: SHARING }), /文脈/u);
  assert.equal(buildGapContributionBody({ intake, summary: '字'.repeat(200), context: 'b', sharing: SHARING }).summary.length, 200);
});

test('refuses a request without a complete sharing permission', () => {
  assert.throws(() => buildGapContributionBody({ intake, summary: 'a', context: 'b', sharing: { domain: 'x', audience: 'x' } }), TypeError);
});

test('sharing is fixed for synthetic runs and comes only from a live grant otherwise', () => {
  assert.deepEqual(sharingFromGrant({ synthetic: true }), SHARING);
  assert.throws(() => sharingFromGrant({ synthetic: false, grant: { contribution: null } }), /共有許可/u);
  assert.throws(() => sharingFromGrant({ synthetic: false }), /共有許可/u);
  assert.deepEqual(
    sharingFromGrant({ synthetic: false, grant: { contribution: { domain: 'd1', audience: 'a1', permissionId: 'p1' } } }),
    { domain: 'd1', audience: 'a1', permissionId: 'p1' },
  );
});

test('a consumed handoff marker builds the same intake, and the marker is gone after one read', () => {
  const target = storage();
  storeKnowledgeGapRequest({ kind: 'official_kb', intakeKind: 'not_found', originRef: ORIGIN }, target);
  const consumed = consumeKnowledgeGapRequest(target);
  assert.deepEqual(consumed, { kind: 'official_kb', intakeKind: 'not_found', originRef: ORIGIN });
  assert.equal(target.value(), null);
  assert.equal(consumeKnowledgeGapRequest(target), null);
  const body = buildGapContributionBody({ intake: consumed, summary: 's', context: 'c', sharing: SHARING });
  assert.equal(body.originRef.id, ORIGIN);
});

test('the research screen wires the registration action only to a consumed marker with an origin', () => {
  const workbench = readFileSync(new URL('../src/components/knowledge/KnowledgeWorkbench.tsx', import.meta.url), 'utf8');
  assert.match(workbench, /import \{ GapCandidateAction \} from '\.\/GapCandidateAction'/u);
  assert.match(workbench, /gap\?\.kind === 'official_kb' && gap\.intakeKind && gap\.originRef/u);
  assert.match(workbench, /\{gapIntake && research && <GapCandidateAction/u);
});

test('the registration component posts the built body and keeps Japanese messages', () => {
  const component = readFileSync(new URL('../src/components/knowledge/GapCandidateAction.tsx', import.meta.url), 'utf8');
  assert.match(component, /buildGapContribution\(/u);
  assert.match(component, /api<[^>]*>\('\/contributions', 'POST', body\)/u);
  assert.match(component, /この未回答をカード候補として登録/u);
  assert.match(component, /NEXT_PUBLIC_ENABLE_COMMON_KNOWLEDGE/u);
  assert.doesNotMatch(component, /messageId|question|content/iu);
});
