import test from 'node:test';
import assert from 'node:assert/strict';
import { completedAnswerTexts, historyToMessages } from '../src/lib/chat-history.mjs';

// チャット画面の fetchSessionMessages から、動きを変えずに切り出した履歴の変換（#255）
test('履歴の行を時刻順に並べ、ID の無い行に画面用の ID を付ける（messageId があればそれを使う）', () => {
  const rows = [
    { messageId: 'm2', role: 'assistant', content: '回答', timestamp: '2026-11-26T00:00:02Z' },
    { id: 'm1', role: 'user', content: '質問', timestamp: '2026-11-26T00:00:01Z' },
    { role: 'assistant', content: 'ID の無い行', timestamp: '2026-11-26T00:00:03Z' },
  ];
  const messages = historyToMessages(rows, 'session-1', () => 42);
  assert.deepEqual(messages.map((m) => m.id), ['m1', 'm2', 'msg-session-1-2-42']);
  assert.equal(messages[1].messageId, 'm2'); // 元の項目は残す
  assert.deepEqual(historyToMessages(undefined, 'session-1'), []);
});

test('読み込んだ回答は、タイプライター効果なしで表示し終えたものとして扱う（質問は含めない）', () => {
  const texts = completedAnswerTexts([
    { id: 'u1', role: 'user', content: '質問' },
    { id: 'a1', role: 'assistant', content: '回答' },
  ]);
  assert.deepEqual(texts, { a1: '回答' });
});
