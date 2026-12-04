import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SEARCH_IDLE_THRESHOLD_MS, SEARCH_WAIT_NOTICE_AFTER_MS, SEARCH_WAIT_NOTICE_TEXT,
  isSearchWaitNoticeTarget, isSearchedResponse, searchWaitNotice,
} from '../src/lib/search-wait-notice.mjs';

const NOW = Date.UTC(2026, 11, 4, 3, 0, 0);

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

test('案内を出し始める時間は速い回の検索（最大 4 秒）より長く、間の基準は KB が止まる 10 分', () => {
  assert.ok(SEARCH_WAIT_NOTICE_AFTER_MS > 4000);
  assert.equal(SEARCH_IDLE_THRESHOLD_MS, 10 * 60 * 1000);
});

test('文言は検索中と言い切らない', () => {
  assert.match(SEARCH_WAIT_NOTICE_TEXT, /^回答を準備しています。/);
  assert.doesNotMatch(SEARCH_WAIT_NOTICE_TEXT, /^資料を探しています/);
});

test('画面を開いて最初の質問は対象', () => {
  assert.equal(isSearchWaitNoticeTarget({ isLawMode: false, lastSearchedAnswerAt: null, sentAt: NOW }), true);
});

test('前の検索した回答から 10 分以上あいたら対象、10 分未満は対象外', () => {
  const at = (ms) => isSearchWaitNoticeTarget({ isLawMode: false, lastSearchedAnswerAt: NOW - ms, sentAt: NOW });
  assert.equal(at(SEARCH_IDLE_THRESHOLD_MS), true);
  assert.equal(at(SEARCH_IDLE_THRESHOLD_MS + 60_000), true);
  assert.equal(at(SEARCH_IDLE_THRESHOLD_MS - 1), false);
  assert.equal(at(60_000), false);
});

test('法令モードでは出さない（法令の KB は止まらない）', () => {
  assert.equal(isSearchWaitNoticeTarget({ isLawMode: true, lastSearchedAnswerAt: null, sentAt: NOW }), false);
  assert.equal(isSearchWaitNoticeTarget({
    isLawMode: true, lastSearchedAnswerAt: NOW - SEARCH_IDLE_THRESHOLD_MS * 3, sentAt: NOW,
  }), false);
});

test('聞き返しは検索しないので「前の検索した回答」に数えない', () => {
  assert.equal(isSearchedResponse('clarify'), false);
  for (const type of ['answer', 'not_found', 'page_candidates', undefined]) {
    assert.equal(isSearchedResponse(type), true, String(type));
  }
});

test('画面が条件と時間を見て案内を渡し、部品は読み上げにも届く形で出す', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useSearchWaitNotice.ts', import.meta.url), 'utf8');
  const part = readFileSync(new URL('../src/components/chat/ChatMessageBubble.tsx', import.meta.url), 'utf8');
  assert.match(page, /useSearchWaitNotice\(\{ loading, isLawMode, isResearch: answerMode === 'research' \}\)/);
  assert.match(page, /searchWait\.recordAnswer\(response\.data\.responseType\)/);
  assert.match(page, /<ChatTypingIndicator answerFirst=\{ANSWER_FIRST\} notice=\{searchWait\.text\} \/>/);
  assert.match(hook, /isSearchWaitNoticeTarget\(\{\s*isLawMode, lastSearchedAnswerAt: lastSearchedAnswerAtRef\.current/);
  assert.match(hook, /if \(!loading \|\| isResearch\) return;/);
  assert.match(hook, /isSearchedResponse\(responseType\)/);
  assert.match(part, /role="status" aria-live="polite"[^>]*>\s*\{notice\}/);
});
