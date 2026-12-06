import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SEARCH_IDLE_BEFORE_NOTICE_MS, SEARCH_WAIT_NOTICE_AFTER_MS, SEARCH_WAIT_NOTICE_TEXT,
  isSharedKbSearchAnswer, searchWaitNotice, shouldOfferSearchWaitNotice,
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

const NOW = 1_800_000_000_000;
const normal = { isLawMode: false, isResearch: false };

test('この画面で検索した回答がまだ無い（開いて最初の質問）ときは、案内を出してよい', () => {
  assert.equal(shouldOfferSearchWaitNotice({ ...normal, lastSearchAnswerAt: null, now: NOW }), true);
});

test('検索した回答が返ってから 10 分たっていなければ、案内を出さない', () => {
  const justNow = shouldOfferSearchWaitNotice({ ...normal, lastSearchAnswerAt: NOW - 60_000, now: NOW });
  const almost = shouldOfferSearchWaitNotice({
    ...normal, lastSearchAnswerAt: NOW - (SEARCH_IDLE_BEFORE_NOTICE_MS - 1), now: NOW,
  });
  assert.equal(justNow, false);
  assert.equal(almost, false);
});

test('検索した回答が返ってから 10 分以上あいたら、案内を出してよい', () => {
  const atLimit = shouldOfferSearchWaitNotice({
    ...normal, lastSearchAnswerAt: NOW - SEARCH_IDLE_BEFORE_NOTICE_MS, now: NOW,
  });
  const longAfter = shouldOfferSearchWaitNotice({ ...normal, lastSearchAnswerAt: NOW - 3_600_000, now: NOW });
  assert.equal(atLimit, true);
  assert.equal(longAfter, true);
});

test('端末の時計が戻されて間が分からないときは、案内を出してよい', () => {
  assert.equal(shouldOfferSearchWaitNotice({ ...normal, lastSearchAnswerAt: NOW + 3_600_000, now: NOW }), true);
});

test('法令モードとじっくり調査の受付では、間があいていても案内を出さない', () => {
  const idle = { lastSearchAnswerAt: null, now: NOW };
  assert.equal(shouldOfferSearchWaitNotice({ isLawMode: true, isResearch: false, ...idle }), false);
  assert.equal(shouldOfferSearchWaitNotice({ isLawMode: false, isResearch: true, ...idle }), false);
});

test('「しばらく使われていなかった」とみなす間は 10 分（共有のナレッジベースが止まるまでの時間）', () => {
  assert.equal(SEARCH_IDLE_BEFORE_NOTICE_MS, 10 * 60 * 1000);
});

test('検索した回答に数えるのは、法令モード以外の、聞き返しでない回答', () => {
  assert.equal(isSharedKbSearchAnswer({ isLawMode: false, responseType: undefined }), true);
  assert.equal(isSharedKbSearchAnswer({ isLawMode: false, responseType: 'pages' }), true);
  assert.equal(isSharedKbSearchAnswer({ isLawMode: false, responseType: 'not_found' }), true);
  assert.equal(isSharedKbSearchAnswer({ isLawMode: false, responseType: 'clarify' }), false);
  assert.equal(isSharedKbSearchAnswer({ isLawMode: true, responseType: undefined }), false);
});

test('案内の文は、検索中と言い切らない', () => {
  assert.doesNotMatch(SEARCH_WAIT_NOTICE_TEXT, /^資料を探しています/);
  assert.match(SEARCH_WAIT_NOTICE_TEXT, /^回答を準備しています。/);
});

test('画面は案内の処理を hook に任せ、回答が返った時に種類を伝える', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useSearchWaitNotice.ts', import.meta.url), 'utf8');
  assert.match(page, /const searchWait = useSearchWaitNotice\(\{ loading, isLawMode, isResearch: answerMode === 'research' && researchModeAvailable \}\);/);
  assert.match(page, /searchWait\.recordAnswer\(response\.data\.responseType\);/);
  // 待ちが始まった時点で決め、出してよい時だけタイマーを置く
  assert.match(hook, /shouldOfferSearchWaitNotice\(\{\s*\.\.\.sentModeRef\.current, lastSearchAnswerAt: lastSearchAnswerAtRef\.current, now: Date\.now\(\),\s*\}\)/);
  assert.match(hook, /if \(isSharedKbSearchAnswer\(\{ isLawMode: sentInLawMode, responseType \}\)\) lastSearchAnswerAtRef\.current = Date\.now\(\);/);
});

test('画面が待ちの時間を数えて案内を渡し、部品は読み上げにも届く形で出す', () => {
  const page = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
  const part = readFileSync(new URL('../src/components/chat/ChatMessageBubble.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../src/hooks/useSearchWaitNotice.ts', import.meta.url), 'utf8');
  assert.match(hook, /searchWaitNotice\(SEARCH_WAIT_NOTICE_AFTER_MS\)/);
  assert.match(page, /<ChatTypingIndicator answerFirst=\{ANSWER_FIRST\} notice=\{searchWait\.text\} \/>/);
  assert.match(part, /role="status" aria-live="polite"[^>]*>\s*\{notice\}/);
});
