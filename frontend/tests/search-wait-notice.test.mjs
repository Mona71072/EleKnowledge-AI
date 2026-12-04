import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SEARCH_WAIT_NOTICE_AFTER_MS, SEARCH_WAIT_NOTICE_TEXT, searchWaitNotice,
} from '../src/lib/search-wait-notice.mjs';

test('速い回（案内の時間より前）は案内を出さない', () => {
  assert.equal(searchWaitNotice(0), '');
  assert.equal(searchWaitNotice(4000), '');
  assert.equal(searchWaitNotice(SEARCH_WAIT_NOTICE_AFTER_MS - 1), '');
});

test('時間がかかっているときは案内を出す', () => {
  assert.equal(searchWaitNotice(SEARCH_WAIT_NOTICE_AFTER_MS), SEARCH_WAIT_NOTICE_TEXT);
  assert.equal(searchWaitNotice(20000), SEARCH_WAIT_NOTICE_TEXT);
});

test('おかしな値では案内を出さない', () => {
  assert.equal(searchWaitNotice(Number.NaN), '');
  assert.equal(searchWaitNotice(Number.POSITIVE_INFINITY), '');
  assert.equal(searchWaitNotice(-1), '');
});

test('案内を出し始める時間は、速い回の検索（最大 4 秒）より長い', () => {
  assert.ok(SEARCH_WAIT_NOTICE_AFTER_MS > 4000);
});

test('画面が待ちの時間を数えて案内を渡し、部品は読み上げにも届く形で出す', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const part = readFileSync(new URL('../src/components/chat/ChatMessageBubble.tsx', import.meta.url), 'utf8');
  assert.match(page, /searchWaitNotice\(SEARCH_WAIT_NOTICE_AFTER_MS\)/);
  assert.match(page, /<ChatTypingIndicator answerFirst=\{ANSWER_FIRST\} notice=\{searchWaitText\} \/>/);
  assert.match(part, /role="status" aria-live="polite"[^>]*>\s*\{notice\}/);
});
