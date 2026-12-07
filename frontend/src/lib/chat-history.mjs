// 履歴 API（GET /chat/sessions/{id}/messages）の行を、画面の会話の一覧（Message）にする純粋な処理。
// チャット画面（app/chat/page.tsx の fetchSessionMessages）から、動きを変えずに切り出した（#255。page.tsx の行数の目安のため）。

import { sortMessagesByTime } from './chat-message-order.mjs';

/**
 * 履歴の行を時刻順に並べ、ID の無い行に画面用の ID を付ける。
 * 履歴 API は行の ID 順。じっくりの古い ID（research-<jobId>）が後ろに回るので時刻順に並べ直す（F21）。
 * @param {unknown[] | undefined} savedMessages 履歴 API の messages
 * @param {string} sessionId 読み込んだ会話の ID（ID の無い行の画面用 ID に使う）
 * @param {() => number} [now] 画面用 ID に添える時刻
 */
export function historyToMessages(savedMessages, sessionId, now = () => Date.now()) {
  return sortMessagesByTime(savedMessages || []).map((msg, idx) => ({
    ...msg,
    id: msg.id || msg.messageId || `msg-${sessionId}-${idx}-${now()}`,
  }));
}

/**
 * 読み込んだ回答の本文を、表示し終えたものとして返す（既存のメッセージはタイプライター効果なしで表示する）。
 * @param {Array<{ id: string, role: string, content: string }>} messages
 * @returns {Record<string, string>}
 */
export function completedAnswerTexts(messages) {
  const completed = {};
  for (const msg of messages || []) {
    if (msg.role === 'assistant') completed[msg.id] = msg.content;
  }
  return completed;
}
