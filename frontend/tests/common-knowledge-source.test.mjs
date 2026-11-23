import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const inbox = readFileSync(new URL('../src/components/knowledge/common-knowledge-inbox.tsx', import.meta.url), 'utf8');

test('the manual work-version save from the inbox declares its source as manual', () => {
  const save = inbox.slice(inbox.indexOf('async function save()'), inbox.indexOf('async function requestReview()'));
  assert.match(save, /source: 'manual'/u);
  assert.doesNotMatch(save, /ai_proposal/u);
});

test('the manual rejection from the inbox declares its source as manual, and only for rejection', () => {
  const transition = inbox.slice(inbox.indexOf('async function transition('), inbox.indexOf('async function submit()'));
  assert.match(transition, /\.\.\.\(next === 'rejected' \? \{ source: 'manual' \} : \{\}\)/u);
});

test('the inbox never sends an ai_proposal source; the AI proposal UI has no ledger write path', () => {
  assert.doesNotMatch(inbox, /ai_proposal/u);
  const card = readFileSync(new URL('../src/components/knowledge/KnowhowCardCheck.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(card, /requestKnowledge|\/draft|\/contributions/u);
});
