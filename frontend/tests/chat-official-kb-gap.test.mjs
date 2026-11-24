import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const chat = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
const gapHook = readFileSync(new URL('../src/hooks/useOfficialKbGap.ts', import.meta.url), 'utf8');
const bubble = readFileSync(new URL('../src/components/chat/ChatMessageBubble.tsx', import.meta.url), 'utf8');

test('normal technical KB not_found exposes the existing admin handoff only after a completed successful lookup', () => {
  // 出す条件はチャット画面が決め、満たすときだけ吹き出しの部品に渡す
  const handed = chat.slice(chat.indexOf('onOpenKbGap={'), chat.indexOf('copied={copiedMessageId', chat.indexOf('onOpenKbGap={')));
  assert.match(handed, /canOpenOfficialKbGap/);
  assert.match(handed, /!isLawMode/);
  assert.ok(handed.includes('!loading'));
  assert.ok(handed.includes('!error'));
  assert.ok(handed.includes('openOfficialKbGap(message.id)'));
  assert.ok(handed.includes(': undefined'));
  // 吹き出しの部品は、見つからない時にだけ、渡されたときだけボタンを出す（表示の 2 つの形の両方）
  const offBlock = bubble.slice(bubble.indexOf("{!answerFirst && message.responseType === 'not_found' && ("), bubble.indexOf("<div className={answerFirst ? 'chat-markdown"));
  assert.ok(offBlock.includes('onOpenKbGap && (') && offBlock.includes('ノウハウカードの候補にする'));
  assert.ok(bubble.includes("{answerFirst && message.responseType === 'not_found' && onOpenKbGap && ("));
  // 渡す処理は useOfficialKbGap にある。渡せたら管理画面へ移る
  assert.ok(chat.includes("router.push('/admin/knowledge/research')"));
  const handoff = gapHook.slice(gapHook.indexOf('const openOfficialKbGap ='), gapHook.indexOf('return { canOpenOfficialKbGap'));
  assert.match(handoff, /gapOriginRef\(messageId\)/u);
  assert.match(handoff, /storeKnowledgeGapRequest\(\{ kind: 'official_kb', intakeKind: 'not_found', originRef \}\)/u);
  const stored = handoff.slice(handoff.indexOf('storeKnowledgeGapRequest('), handoff.indexOf('onFailed()'));
  assert.doesNotMatch(stored, /userId|query|content|question|messageId/iu);
});

test('field material AI consent names every value sent to the suggestion endpoint', () => {
  const panel = readFileSync(new URL('../src/components/knowledge/KnowledgeFieldMaterialPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /選んだ抜粋・確認テーマ・資料名・確認日（本日）をAIへ送ってよいことを確認した/u);
  assert.match(panel, /確認日/);
});
