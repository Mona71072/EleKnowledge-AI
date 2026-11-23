import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chat = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');

test('normal technical KB not_found exposes the existing admin handoff only after a completed successful lookup', () => {
  const notFound = chat.slice(chat.indexOf("{message.responseType === 'not_found' && ("), chat.indexOf('<div className="chat-markdown', chat.indexOf("{message.responseType === 'not_found' && (")));
  assert.match(notFound, /canOpenOfficialKbGap/);
  assert.match(notFound, /!isLawMode/);
  assert.ok(notFound.includes('!loading'));
  assert.ok(notFound.includes('!error'));
  assert.match(notFound, /openOfficialKbGap/);
  assert.match(notFound, /ノウハウカードの候補にする/);
  assert.match(notFound, /openOfficialKbGap\(message\.id\)/u);
  const handoff = chat.slice(chat.indexOf('const openOfficialKbGap ='), chat.indexOf('const handleNewSession ='));
  assert.match(handoff, /gapOriginRef\(messageId\)/u);
  assert.match(handoff, /storeKnowledgeGapRequest\(\{ kind: 'official_kb', intakeKind: 'not_found', originRef \}\)/u);
  const stored = handoff.slice(handoff.indexOf('storeKnowledgeGapRequest('), handoff.indexOf('router.push'));
  assert.doesNotMatch(stored, /userId|query|content|question|messageId/iu);
});

test('field material AI consent names every value sent to the suggestion endpoint', () => {
  const panel = readFileSync(new URL('../src/components/knowledge/KnowledgeFieldMaterialPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /選んだ抜粋・確認テーマ・資料名・確認日（本日）をAIへ送ってよいことを確認した/u);
  assert.match(panel, /確認日/);
});
