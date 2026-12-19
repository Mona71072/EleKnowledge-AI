import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STREAM_SEARCH_SLOW_AFTER_MS, createSseParser, initialStreamState, isFinished, markInterrupted, markSearchSlow,
  markStopped, markUnconfirmed, readRagStream, reduceStreamEvent, streamNotice, streamStatusLabel,
} from '../src/lib/rag-stream.mjs';

// サーバー（lambda/rag/rag-function/stream_events.py の format_event）と同じ形
const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const PING = ': ping\n\n';
const streamHookSource = readFileSync(new URL('../src/hooks/useRagStream.ts', import.meta.url), 'utf8');

const SEQUENCE = [
  ['stage', { key: 'accepted', sessionId: 's1' }],
  ['context', { modelFromQuestion: 'AXIEZ-LINKs' }],
  ['stage', { key: 'search', state: 'start' }],
  ['stage', { key: 'search', state: 'done', count: 12 }],
  ['sources', { pageCandidates: [{ title: 'A' }], sourceDocuments: [], citations: [] }],
  ['stage', { key: 'answer', state: 'start' }],
  ['delta', { text: '資料から' }],
  ['delta', { text: '分かること\n- 溝' }],
  ['done', { sessionId: 's1', content: '資料から分かること\n- 溝', responseType: 'pages', aiMessageId: 'm2' }],
];

function runAll(events) {
  return events.reduce((state, [event, data]) => reduceStreamEvent(state, { event, data }), initialStreamState());
}

test('parser joins events split across chunks and skips keep-alive lines', () => {
  const text = PING + SEQUENCE.map(([name, data]) => sse(name, data)).join(PING);
  const parser = createSseParser();
  const got = [];
  for (let i = 0; i < text.length; i += 7) got.push(...parser.feed(text.slice(i, i + 7)));
  assert.deepEqual(got.map((e) => e.event), SEQUENCE.map(([name]) => name));
  assert.deepEqual(got.at(-1).data, SEQUENCE.at(-1)[1]);
});

test('復旧時の表示用読み直しには、履歴確認に使った clientRequestId を渡す', () => {
  assert.match(streamHookSource, /options\.fetchSessionMessages\(sessionId, mode, stillWanted, clientRequestId\)/u);
});

test('parser keeps newlines inside the text and tolerates CRLF and a broken event', () => {
  const parser = createSseParser();
  const got = parser.feed(
    'event: delta\r\ndata: {"text":"一行目\\n二行目"}\r\n\r\n' + 'event: delta\ndata: {broken\n\n' + sse('delta', { text: '続き' }),
  );
  assert.deepEqual(got, [
    { event: 'delta', data: { text: '一行目\n二行目' } },
    { event: 'delta', data: { text: '続き' } },
  ]);
});

test('state follows the events and the text equals the final content', () => {
  const phases = [];
  let state = initialStreamState();
  for (const [event, data] of SEQUENCE) {
    state = reduceStreamEvent(state, { event, data });
    phases.push(state.phase);
  }
  assert.deepEqual(phases, ['accepted', 'accepted', 'searching', 'searching', 'searching',
    'answering', 'answering', 'answering', 'done']);
  assert.equal(state.sessionId, 's1');
  assert.equal(state.modelFromQuestion, 'AXIEZ-LINKs');
  assert.equal(state.sourceCount, 12);
  assert.deepEqual(state.sources.pageCandidates, [{ title: 'A' }]);
  assert.equal(state.text, state.result.content);
});

test('sources arrive before the first delta', () => {
  const names = SEQUENCE.map(([name]) => name);
  assert.ok(names.indexOf('sources') < names.indexOf('delta'));
  const beforeAnswer = runAll(SEQUENCE.slice(0, 6));
  assert.equal(beforeAnswer.text, '');
  assert.ok(beforeAnswer.sources);
});

test('done wins when the deltas and the final content differ', () => {
  const state = runAll([['delta', { text: '途中' }], ['done', { content: '全文' }]]);
  assert.equal(state.text, '全文');
});

test('clarify and not_found finish without deltas', () => {
  const state = runAll([
    ['stage', { key: 'accepted', sessionId: 's1' }],
    ['done', { content: '症状を教えてください', responseType: 'clarify' }],
  ]);
  assert.equal(state.phase, 'done');
  assert.equal(state.text, '症状を教えてください');
});

test('events after the end are ignored and the received text is kept', () => {
  const partial = runAll(SEQUENCE.slice(0, 7));
  const interrupted = markInterrupted(partial);
  assert.equal(interrupted.phase, 'interrupted');
  assert.equal(interrupted.text, '資料から');
  assert.equal(reduceStreamEvent(interrupted, { event: 'delta', data: { text: 'X' } }), interrupted);
  const stopped = markStopped(partial);
  assert.equal(stopped.phase, 'stopped');
  assert.equal(markInterrupted(stopped), stopped);
  assert.equal(markStopped(runAll(SEQUENCE)).phase, 'done');
  assert.equal(isFinished(partial), false);
  assert.equal(isFinished(stopped), true);
});

test('error event keeps the message body', () => {
  const state = runAll([['stage', { key: 'accepted' }], ['error', { message: 'failed', errorCode: 'E1' }]]);
  assert.equal(state.phase, 'error');
  assert.deepEqual(state.error, { message: 'failed', errorCode: 'E1' });
});

test('status line wording', () => {
  assert.equal(streamStatusLabel(initialStreamState()), '質問を受け付けました');
  assert.equal(streamStatusLabel(runAll(SEQUENCE.slice(0, 3))), '資料を探しています');
  assert.equal(streamStatusLabel(runAll(SEQUENCE.slice(0, 6))), '12 件の資料から回答を作っています');
  assert.equal(streamStatusLabel(runAll(SEQUENCE), 8.4), '12 件の資料を確認・8 秒');
  assert.equal(streamStatusLabel(markStopped(runAll(SEQUENCE.slice(0, 7))), 5), '12 件の資料を確認');
  assert.equal(streamStatusLabel(runAll([['stage', { key: 'accepted' }], ['done', { content: 'x' }]]), 1), '');
  const notFound = runAll([['stage', { key: 'accepted' }], ['stage', { key: 'search', state: 'start' }],
    ['stage', { key: 'search', state: 'done', count: 0 }], ['done', { content: 'x', responseType: 'not_found' }]]);
  assert.equal(streamStatusLabel(notFound, 3), '');
});

test('notices for stopped and interrupted answers', () => {
  const partial = runAll(SEQUENCE.slice(0, 7));
  assert.match(streamNotice(markStopped(partial)), /^表示を止めました/);
  assert.match(streamNotice(markInterrupted(partial), true), /読み込み直しています$/);
  assert.match(streamNotice(markInterrupted(partial), false), /^回答を最後まで受け取れませんでした/);
  assert.equal(streamNotice(runAll(SEQUENCE)), '');
});

// --- fetch の読み取り ---

function streamResponse(chunks, { failAfter = false } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
    body: {
      getReader: () => ({
        async read() {
          if (index < chunks.length) return { done: false, value: encoder.encode(chunks[index++]) };
          if (failAfter) throw new TypeError('network error');
          return { done: true, value: undefined };
        },
      }),
    },
  };
}

test('readRagStream sends the token in the header and reports done', async () => {
  const calls = [];
  const events = [];
  const body = SEQUENCE.map(([name, data]) => sse(name, data)).join('');
  const result = await readRagStream({
    url: 'https://api.example/rag/query/stream',
    token: 'TOKEN',
    payload: { query: 'q' },
    onEvent: (event) => events.push(event),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return streamResponse([body.slice(0, 50), body.slice(50)]);
    },
  });
  assert.deepEqual(result, { outcome: 'done' });
  assert.equal(events.length, SEQUENCE.length);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer TOKEN');
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: 'q' });
});

test('readRagStream splits a multi-byte character across chunks without garbling', async () => {
  const bytes = new TextEncoder().encode(sse('delta', { text: '溝を確認' }));
  const response = streamResponse([]);
  let step = 0;
  response.body.getReader = () => ({
    async read() {
      step += 1;
      if (step === 1) return { done: false, value: bytes.slice(0, 31) }; // 文字の途中で切る
      if (step === 2) return { done: false, value: bytes.slice(31) };
      return { done: true, value: undefined };
    },
  });
  const events = [];
  await readRagStream({ url: 'u', token: 't', payload: {}, onEvent: (e) => events.push(e), fetchImpl: async () => response });
  assert.deepEqual(events, [{ event: 'delta', data: { text: '溝を確認' } }]);
});

test('readRagStream reports interrupted when the stream ends or breaks before done', async () => {
  const partial = SEQUENCE.slice(0, 7).map(([name, data]) => sse(name, data)).join('');
  for (const failAfter of [false, true]) {
    const events = [];
    const result = await readRagStream({
      url: 'u', token: 't', payload: {}, onEvent: (e) => events.push(e),
      fetchImpl: async () => streamResponse([partial], { failAfter }),
    });
    assert.deepEqual(result, { outcome: 'interrupted' });
    assert.equal(events.length, 7);
  }
});

test('readRagStream reports unconfirmed when the request fails before any response', async () => {
  // 本文が届いた後・応答の見出しの前に切れても、fetch は同じ失敗になる。届いていないとは言えない
  const result = await readRagStream({
    url: 'u', token: 't', payload: {}, onEvent: () => assert.fail('no events'),
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
  });
  assert.deepEqual(result, { outcome: 'unconfirmed', errorName: 'TypeError' });
});

test('an unconfirmed request is finished, keeps what it has, and tells the user not to assume it failed', () => {
  const state = markUnconfirmed(initialStreamState());
  assert.equal(state.phase, 'unconfirmed');
  assert.equal(isFinished(state), true);
  assert.equal(streamStatusLabel(state), '');
  assert.match(streamNotice(state, true), /確かめています$/);
  assert.match(streamNotice(state, false), /もう一度送ってください$/);
  const done = reduceStreamEvent(initialStreamState(), { event: 'done', data: { content: 'x' } });
  assert.equal(markUnconfirmed(done), done);
});

test('readRagStream reports aborted when the user stops', async () => {
  const controller = new AbortController();
  controller.abort();
  const before = await readRagStream({
    url: 'u', token: 't', payload: {}, signal: controller.signal, onEvent: () => {},
    fetchImpl: async () => { throw new DOMException('aborted', 'AbortError'); },
  });
  assert.equal(before.outcome, 'aborted');
  const during = await readRagStream({
    url: 'u', token: 't', payload: {}, signal: controller.signal, onEvent: () => {},
    fetchImpl: async () => streamResponse([sse('stage', { key: 'accepted' })], { failAfter: true }),
  });
  assert.deepEqual(during, { outcome: 'aborted' });
});

test('readRagStream returns the status and body for a non-200 response', async () => {
  const result = await readRagStream({
    url: 'u', token: 't', payload: {}, onEvent: () => assert.fail('no events'),
    fetchImpl: async () => ({ status: 400, json: async () => ({ message: 'Query is required' }) }),
  });
  assert.deepEqual(result, { outcome: 'http_error', status: 400, body: { message: 'Query is required' } });
  const noBody = await readRagStream({
    url: 'u', token: 't', payload: {}, onEvent: () => {},
    fetchImpl: async () => ({ status: 401, json: async () => { throw new SyntaxError('x'); } }),
  });
  assert.deepEqual(noBody, { outcome: 'http_error', status: 401, body: null });
});

test('readRagStream reports error when the last event is error', async () => {
  const body = sse('stage', { key: 'accepted' }) + sse('error', { message: 'failed' });
  const result = await readRagStream({
    url: 'u', token: 't', payload: {}, onEvent: () => {}, fetchImpl: async () => streamResponse([body]),
  });
  assert.deepEqual(result, { outcome: 'error' });
});

// --- 画面の回答 1 件に重ねる中身 ---

import {
  canUseStreaming, isStreamNotAllowed, isStreamRouteMissing, streamMessagePatch, streamingAudience,
} from '../src/lib/rag-stream.mjs';

test('flag decides the audience only for the exact values', () => {
  assert.equal(streamingAudience('on'), 'all');
  assert.equal(streamingAudience('admin'), 'admin');
  for (const value of [undefined, '', 'true', 'ON', 'off', 'Admin', 'all']) assert.equal(streamingAudience(value), 'off');
});

test('admin audience streams only for a confirmed admin', () => {
  assert.equal(canUseStreaming('all', false), true);
  assert.equal(canUseStreaming('all', true), true);
  assert.equal(canUseStreaming('admin', true), true);
  assert.equal(canUseStreaming('admin', false), false);
  assert.equal(canUseStreaming('admin', undefined), false);
  assert.equal(canUseStreaming('off', true), false);
});

test('a refusal for being outside the audience is told apart from other 403s', () => {
  assert.equal(isStreamNotAllowed(403, { error: 'Forbidden', code: 'StreamingNotAllowed' }), true);
  assert.equal(isStreamNotAllowed(403, { error: 'Forbidden', message: 'このセッションは別の利用者のものです' }), false);
  assert.equal(isStreamNotAllowed(403, null), false);
  assert.equal(isStreamNotAllowed(400, { code: 'StreamingNotAllowed' }), false);
});

test('message patch shows sources before the answer text and keeps them at the end', () => {
  const waiting = streamMessagePatch(initialStreamState(), 0);
  assert.deepEqual(waiting, { content: '', stream: { phase: 'waiting', label: '質問を受け付けました', notice: '' } });

  const withSources = streamMessagePatch(runAll(SEQUENCE.slice(0, 6)), 3);
  assert.equal(withSources.content, '');
  assert.equal(withSources.responseType, 'pages');
  assert.deepEqual(withSources.pageCandidates, [{ title: 'A' }]);
  assert.equal(withSources.stream.label, '12 件の資料から回答を作っています');

  const done = streamMessagePatch(runAll(SEQUENCE), 8);
  assert.equal(done.content, '資料から分かること\n- 溝');
  assert.deepEqual(done.pageCandidates, [{ title: 'A' }]); // done に無い項目は sources の値を使う
  assert.deepEqual(done.stream, { phase: 'done', label: '12 件の資料を確認・8 秒', notice: '' });
});

test('message patch for clarify carries the questions and no status line', () => {
  const state = runAll([['stage', { key: 'accepted' }],
    ['done', { content: '教えてください', responseType: 'clarify', clarifyQuestions: ['症状は？'] }]]);
  const patch = streamMessagePatch(state, 1);
  assert.equal(patch.responseType, 'clarify');
  assert.deepEqual(patch.clarifyQuestions, ['症状は？']);
  assert.equal(patch.stream.label, '');
  assert.equal('pageCandidates' in patch, false);
});

test('message patch for an interrupted answer keeps the text and explains', () => {
  const state = markInterrupted(runAll(SEQUENCE.slice(0, 7)));
  assert.equal(streamMessagePatch(state, 5, true).stream.notice, '通信が途切れました。回答を読み込み直しています');
  assert.equal(streamMessagePatch(state, 5).content, '資料から');
});

test('only a missing route allows the sync fallback', () => {
  assert.equal(isStreamRouteMissing(404, null), true);
  assert.equal(isStreamRouteMissing(404, { message: 'Not Found' }), true);
  // 会話が見つからない 404 は Lambda の返事。経路はあるので、同期へ送り直さない
  assert.equal(isStreamRouteMissing(404, { error: 'NotFound', message: 'Session not found' }), false);
  assert.equal(isStreamRouteMissing(403, { message: 'Missing Authentication Token' }), true);
  assert.equal(isStreamRouteMissing(403, { error: 'Forbidden', message: 'このセッションは別の利用者のものです' }), false);
  assert.equal(isStreamRouteMissing(400, { message: 'Query is required' }), false);
  assert.equal(isStreamRouteMissing(401, null), false);
});

// --- 法令モード（設計 10 章。第 1 段: 既定オフ） ---

import { canStreamMode } from '../src/lib/rag-stream.mjs';

const LAW_SEQUENCE = [
  ['stage', { key: 'accepted', sessionId: 'law-1' }],
  ['context', { modelFromQuestion: null }],
  ['stage', { key: 'search', state: 'start' }],
  ['stage', { key: 'search', state: 'done', count: 3 }],
  ['sources', {
    pageCandidates: [],
    citations: ['昭和二十五年政令第三百三十八号 第百二十九条の三'],
    sourceDocuments: [{
      documentName: '昭和二十五年政令第三百三十八号 第百二十九条の三', category: '法令', relevance: 0.8,
      lawCitation: { lawId: '325CO0000000338', lawTitle: '建築基準法施行令', effectiveDate: '2026-04-01',
        sourceUrl: 'https://laws.e-gov.go.jp/law/325CO0000000338', provisionReference: '第百二十九条の三' },
      referenceCoverage: 'full', referenceCoverageReason: 'full_text',
    }],
  }],
  ['stage', { key: 'answer', state: 'start' }],
  ['delta', { text: '建築基準法施行令' }],
  ['done', { sessionId: 'law-1', content: '建築基準法施行令', responseType: 'pages', aiMessageId: 'm9',
    pageCandidates: [], citations: [], sourceDocuments: [] }],
];

test('law mode streams only when both the normal and the law flags include the user', () => {
  const off = { normal: 'admin', law: 'off' };
  // 既定（法令のフラグが未設定＝オフ）では、法令はストリームを呼ばない。通常モードは今までどおり
  assert.equal(canStreamMode('law', { normal: 'admin', law: streamingAudience(undefined) }, true), false);
  assert.equal(canStreamMode('law', off, true), false);
  assert.equal(canStreamMode('normal', off, true), true);
  assert.equal(canStreamMode('normal', off, false), false);
  // 法令を管理者だけに開く
  const lawAdmin = { normal: 'all', law: 'admin' };
  assert.equal(canStreamMode('law', lawAdmin, true), true);
  assert.equal(canStreamMode('law', lawAdmin, false), false);
  assert.equal(canStreamMode('normal', lawAdmin, false), true);
  // 通常の対象の外なら、法令のフラグだけでは使わない（サーバーも両方の対象を求める）
  assert.equal(canStreamMode('law', { normal: 'off', law: 'all' }, true), false);
  assert.equal(canStreamMode('law', { normal: 'admin', law: 'all' }, false), false);
  assert.equal(canStreamMode('law', { normal: 'all', law: 'all' }, false), true);
  // ほかのモードは使わない
  assert.equal(canStreamMode('spec', { normal: 'all', law: 'all' }, true), false);
  assert.equal(canStreamMode(undefined, { normal: 'all', law: 'all' }, true), false);
});

test('law flag accepts only the exact values (unset is off)', () => {
  for (const value of [undefined, '', 'off', 'true', 'ON', 'all', 'Admin']) {
    assert.equal(canStreamMode('law', { normal: 'all', law: streamingAudience(value) }, true), false, String(value));
  }
  assert.equal(canStreamMode('law', { normal: 'all', law: streamingAudience('admin') }, true), true);
  assert.equal(canStreamMode('law', { normal: 'all', law: streamingAudience('on') }, false), true);
});

test('law wording says laws and provisions instead of documents', () => {
  assert.equal(streamStatusLabel(initialStreamState(), undefined, 'law'), '質問を受け付けました');
  assert.equal(streamStatusLabel(runAll(LAW_SEQUENCE.slice(0, 3)), undefined, 'law'), '法令を探しています');
  // 検索が 5 秒を超えたら、法令にも待ちの案内を足す。法令は未計測なので、秒数を言わない文にする（#307）
  assert.equal(
    streamStatusLabel(markSearchSlow(runAll(LAW_SEQUENCE.slice(0, 3))), undefined, 'law'),
    '法令を探しています。検索に時間がかかっています。このタブを開いたままなら、ほかのタブで作業していても検索は続きます',
  );
  assert.equal(streamStatusLabel(runAll(LAW_SEQUENCE.slice(0, 6)), undefined, 'law'), '3 件の条文から回答を作っています');
  assert.equal(streamStatusLabel(runAll(LAW_SEQUENCE), 17.6, 'law'), '3 件の条文を確認・18 秒');
  assert.equal(streamStatusLabel(markStopped(runAll(LAW_SEQUENCE.slice(0, 7))), 5, 'law'), '3 件の条文を確認');
  // 該当なし（0 件）は通常と同じく出さない
  const notFound = runAll([['stage', { key: 'accepted' }], ['stage', { key: 'search', state: 'start' }],
    ['stage', { key: 'search', state: 'done', count: 0 }], ['done', { content: '現行法令データから…', responseType: 'not_found' }]]);
  assert.equal(streamStatusLabel(notFound, 2, 'law'), '');
  // 止めた・途切れたときの案内は通常と同じ
  assert.equal(streamNotice(markStopped(runAll(LAW_SEQUENCE.slice(0, 7)))),
    '表示を止めました。回答の続きは、この会話を開き直すと読めます');
  // モードを渡さなければ通常の文言（今までの呼び出しは変わらない）
  assert.equal(streamStatusLabel(runAll(LAW_SEQUENCE.slice(0, 3))), '資料を探しています');
});

test('law message patch shows the provisions with coverage before the answer text', () => {
  const beforeText = streamMessagePatch(runAll(LAW_SEQUENCE.slice(0, 6)), 2, false, 'law');
  assert.equal(beforeText.content, '');
  assert.equal(beforeText.stream.label, '3 件の条文から回答を作っています');
  assert.equal(beforeText.sourceDocuments[0].lawCitation.provisionReference, '第百二十九条の三');
  assert.equal(beforeText.sourceDocuments[0].referenceCoverage, 'full');
  const done = streamMessagePatch(runAll(LAW_SEQUENCE), 18, false, 'law');
  assert.equal(done.content, '建築基準法施行令');
  assert.equal(done.stream.label, '3 件の条文を確認・18 秒');
});

test('検索の段階が長いときだけ、「資料を探しています」に待ちの案内を足す（#285 の問い 2）', () => {
  assert.equal(STREAM_SEARCH_SLOW_AFTER_MS, 5000);
  const searching = runAll(SEQUENCE.slice(0, 3));
  assert.equal(searching.searchSlow, false);
  const slow = markSearchSlow(searching);
  assert.notEqual(slow, searching); // 元の状態は書き換えない
  assert.equal(searching.searchSlow, false);
  assert.equal(
    streamStatusLabel(slow),
    '資料を探しています。しばらく使われていなかったときは、最初の検索に 20 秒ほどかかることがあります。このタブを開いたままなら、ほかのタブで作業していても検索は続きます',
  );
  // 検索が終わって回答を作り始めたら、案内は消える
  const answering = reduceStreamEvent(reduceStreamEvent(slow, { event: 'stage', data: { key: 'search', state: 'done', count: 3 } }),
    { event: 'stage', data: { key: 'answer', state: 'start' } });
  assert.equal(streamStatusLabel(answering), '3 件の資料から回答を作っています');
});

test('検索の段階でなければ、markSearchSlow は状態を変えない', () => {
  const waiting = initialStreamState();
  assert.equal(markSearchSlow(waiting), waiting);
  const answering = runAll(SEQUENCE.slice(0, 6));
  assert.equal(markSearchSlow(answering), answering);
  const stopped = markStopped(runAll(SEQUENCE.slice(0, 3)));
  assert.equal(markSearchSlow(stopped), stopped);
});

test('a sync answer cut by the 29 second gateway limit is not an error: it is read back, never resent', async () => {
  const { markTimedOut, isGatewayTimeout, isFinished, initialStreamState, streamNotice, streamMessagePatch, reduceStreamEvent } =
    await import('../src/lib/rag-stream.mjs');
  assert.equal(isGatewayTimeout(504), true);
  for (const status of [200, 400, 401, 403, 404, 429, 500, 502, 503, undefined, null, '504']) {
    assert.equal(isGatewayTimeout(status), false, String(status));
  }
  // 続きの会話: 読み直している間の案内と、読み直せなかったときの案内
  const known = markTimedOut(initialStreamState(), 'session-1');
  assert.equal(known.phase, 'timed_out');
  assert.equal(known.sessionId, 'session-1');
  assert.equal(isFinished(known), true);
  assert.equal(streamNotice(known, true), '回答の作成に時間がかかっています。保存された回答を確認しています');
  assert.equal(streamNotice(known, false), '回答が画面に届きませんでした。少し待ってからこの会話を開き直し、回答が保存されているか確認してください');
  // 新しい会話: 画面に会話の ID が無いので、会話一覧で確かめるよう案内する
  const fresh = markTimedOut(initialStreamState(), null);
  assert.equal(fresh.sessionId, null);
  assert.equal(streamNotice(fresh, false), '回答が画面に届きませんでした。少し待ってから、左の会話一覧に今回の会話があるか確認してください');
  // どの案内も、送り直しを勧めない・英語の原文や「エラー」を出さない（確認できるまで同じ質問を送り直さない）
  for (const notice of [streamNotice(known, true), streamNotice(known, false), streamNotice(fresh, false)]) {
    assert.doesNotMatch(notice, /エラー|timed out|もう一度送|送り直/u);
  }
  // 回答の欄には案内だけが出る（本文は空）。後から届いたイベントで状態は変わらない
  const patch = streamMessagePatch(known, 0, true);
  assert.equal(patch.content, '');
  assert.equal(patch.stream.phase, 'timed_out');
  assert.equal(patch.stream.notice, streamNotice(known, true));
  assert.equal(reduceStreamEvent(known, { event: 'delta', data: { text: 'x' } }).phase, 'timed_out');
  assert.equal(markTimedOut({ ...initialStreamState(), phase: 'done' }, 'session-1').phase, 'done');
});

// 読み直しの判定（#255。2026-11-25 mona の提案）: 履歴の順序や文面ではなく、送信ごとの clientRequestId で照合する
test('読み直しは、同じ clientRequestId を持つ回答の行があるときだけ「届いた」とみなす', async () => {
  const { hasSavedAnswerFor } = await import('../src/lib/rag-stream.mjs');
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const answered = [
    { messageId: 'u1', role: 'user', content: '質問' },
    { messageId: 'a1', role: 'assistant', content: '回答', clientRequestId: idA },
  ];
  assert.equal(hasSavedAnswerFor(answered, idA), true);
  assert.equal(hasSavedAnswerFor(answered, idB), false);
  // 質問の行だけあって回答がまだ無い
  assert.equal(hasSavedAnswerFor(answered.slice(0, 1), idA), false);
  // 質問の行に同じ ID があっても、回答の行でなければ数えない
  assert.equal(hasSavedAnswerFor([{ messageId: 'u1', role: 'user', content: '質問', clientRequestId: idA }], idA), false);
  // 壊れた入力・ID の無い呼び出しは「届いていない」
  for (const broken of [null, undefined, 'x', [null, {}]]) assert.equal(hasSavedAnswerFor(broken, idA), false);
  for (const id of [undefined, null, '', 123, 'a b', 'x'.repeat(65)]) assert.equal(hasSavedAnswerFor(answered, id), false);
});

test('mona の再現: 質問 A → 質問 B → A への回答 の順に保存されても、B は復旧扱いにならず、A は自分の回答で復旧する', async () => {
  const { hasSavedAnswerFor } = await import('../src/lib/rag-stream.mjs');
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  // 二つの処理で質問行と回答行の書き込みが交差した履歴
  const crossed = [
    { messageId: 'uA', role: 'user', content: '質問 A' },
    { messageId: 'uB', role: 'user', content: '質問 B' },
    { messageId: 'aA', role: 'assistant', content: 'A への回答', clientRequestId: idA },
  ];
  assert.equal(hasSavedAnswerFor(crossed, idA), true);
  assert.equal(hasSavedAnswerFor(crossed, idB), false);
  // その後 B の回答が保存されれば、B も復旧する
  const later = [...crossed, { messageId: 'aB', role: 'assistant', content: 'B への回答', clientRequestId: idB }];
  assert.equal(hasSavedAnswerFor(later, idB), true);
});

test('mona の再現: 別のタブから同じ文面の質問を同じ会話に送っても、ID で区別できる', async () => {
  const { hasSavedAnswerFor } = await import('../src/lib/rag-stream.mjs');
  const thisTab = '33333333-3333-4333-8333-333333333333';
  const otherTab = '44444444-4444-4444-8444-444444444444';
  const otherTabAnswered = [
    { messageId: 'u1', role: 'user', content: '同じ文面' },
    { messageId: 'a1', role: 'assistant', content: '別のタブへの回答', clientRequestId: otherTab },
    { messageId: 'u2', role: 'user', content: '同じ文面' },
  ];
  assert.equal(hasSavedAnswerFor(otherTabAnswered, thisTab), false);
  assert.equal(hasSavedAnswerFor(otherTabAnswered, otherTab), true);
});

test('ID の無い古い行だけの履歴（古い Lambda が保存した回答）では、復旧扱いにしない', async () => {
  const { hasSavedAnswerFor } = await import('../src/lib/rag-stream.mjs');
  const legacy = [
    { messageId: 'u1', role: 'user', content: '待っている質問' },
    { messageId: 'a1', role: 'assistant', content: '回答' },
    { id: 'u2', role: 'user', content: '待っている質問' },
    { id: 'a2', role: 'assistant', content: '回答', clientRequestId: null },
  ];
  assert.equal(hasSavedAnswerFor(legacy, '55555555-5555-4555-8555-555555555555'), false);
});

// --- 読み直しの競合（#255 別ベンダーのレビュー ①〜④） ---

import { createViewTracker, recoverSavedAnswer, refreshSessionsWhileWaiting } from '../src/lib/rag-stream.mjs';

const ANSWER_ID = '66666666-6666-4666-8666-666666666666';
const savedAnswer = [
  { messageId: 'u1', role: 'user', content: '質問' },
  { messageId: 'a1', role: 'assistant', content: '回答', clientRequestId: ANSWER_ID },
];
const noWait = async () => {};
const never = () => new Promise(() => {});

test('① 送信の後に別の会話へ移ったら（画面の世代が進んだら）、その送信の ID はもう今の画面のものではない', () => {
  let n = 0;
  const view = createViewTracker(() => `id-${(n += 1)}`);
  const sentInA = view.issue();
  assert.equal(view.isSameView(sentInA), true);
  // 会話 B を開いた（detachStream）
  view.advance();
  assert.equal(view.isSameView(sentInA), false);
  // B で送った質問は B の画面のもの
  const sentInB = view.issue();
  assert.equal(view.isSameView(sentInB), true);
  assert.equal(view.generation(), 1);
  // 覚えていない ID・壊れた値は「今の画面のもの」と読まない
  for (const unknown of ['other', undefined, null]) assert.equal(view.isSameView(unknown), false);
  // 既定の ID は UUID（サーバーの検証に合う）
  assert.match(createViewTracker().issue(), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
});

test('② 手放された読み直し（次の質問・会話の切り替え）は、回答が見つかっても会話を読み込み直さない（画面の一覧を置き換えない）', async () => {
  for (const leaveAt of ['before_fetch', 'during_fetch']) {
    let current = true;
    const reloads = [];
    const outcome = await recoverSavedAnswer({
      clientRequestId: ANSWER_ID, attempts: 5, wait: async () => { if (leaveAt === 'before_fetch') current = false; },
      isCurrent: () => current,
      fetchHistory: async () => { if (leaveAt === 'during_fetch') current = false; return savedAnswer; },
      reload: async () => { reloads.push(1); return 'ok'; },
      isAuthError: () => false,
    });
    assert.equal(outcome, 'left', leaveAt);
    assert.deepEqual(reloads, [], leaveAt);
  }
});

test('③ 回答を見つけた直後の読み込み直しが失敗したら、成功とみなさず次の回でやり直す', async () => {
  const results = ['failed', 'failed', 'ok'];
  let reloads = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 5, wait: noWait, isCurrent: () => true,
    fetchHistory: async () => savedAnswer,
    reload: async () => results[reloads++],
    isAuthError: () => false,
  });
  assert.equal(outcome, 'recovered');
  assert.equal(reloads, 3);
});

test('③ 読み込み直しが最後まで失敗したら「読み直せなかった」（gave_up）になり、確認中のまま終わらない', async () => {
  let reloads = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 4, wait: noWait, isCurrent: () => true,
    fetchHistory: async () => savedAnswer,
    reload: async () => { reloads += 1; return 'failed'; },
    isAuthError: () => false,
  });
  assert.equal(outcome, 'gave_up');
  assert.equal(reloads, 4);
});

test('読み直しの終わり方: 回答が来ないまま尽きる・一時的な失敗は続ける・認証切れで止まる', async () => {
  const base = { clientRequestId: ANSWER_ID, attempts: 3, wait: noWait, isCurrent: () => true, reload: async () => 'ok' };
  assert.equal(await recoverSavedAnswer({ ...base, fetchHistory: async () => savedAnswer.slice(0, 1), isAuthError: () => false }), 'gave_up');
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls < 3) throw new Error('500'); return savedAnswer; };
  assert.equal(await recoverSavedAnswer({ ...base, fetchHistory: flaky, isAuthError: () => false }), 'recovered');
  const expired = Object.assign(new Error('401'), { status: 401 });
  assert.equal(await recoverSavedAnswer({
    ...base, fetchHistory: async () => { throw expired; }, isAuthError: (err) => err === expired,
  }), 'auth');
});

test('項目20: 履歴 GET の 401 は、画面離脱後なら認証遷移せず、同一画面なら従来どおり認証切れにする', async () => {
  const expired = Object.assign(new Error('401'), { status: 401 });
  let current = true;
  let authChecks = 0;
  const isAuthError = (err) => { authChecks += 1; return err === expired; };

  const left = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 1, wait: noWait, isCurrent: () => current,
    fetchHistory: async () => { current = false; throw expired; },
    reload: async () => assert.fail('履歴 GET の認証切れで reload しない'),
    isAuthError,
  });
  assert.equal(left, 'left');
  assert.equal(authChecks, 0);

  current = true;
  const stillHere = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 1, wait: noWait, isCurrent: () => current,
    fetchHistory: async () => { throw expired; },
    reload: async () => assert.fail('履歴 GET の認証切れで reload しない'),
    isAuthError,
  });
  assert.equal(stillHere, 'auth');
  assert.equal(authChecks, 1);
});

test('項目20: reload 待機中に画面を離れた後の401も認証遷移扱いにしない', async () => {
  const expired = Object.assign(new Error('401'), { status: 401 });
  let current = true;
  let authChecks = 0;
  const isAuthError = (err) => { authChecks += 1; return err === expired; };
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 1, wait: noWait, isCurrent: () => current,
    fetchHistory: async () => savedAnswer,
    reload: async () => { current = false; throw expired; },
    isAuthError,
  });
  assert.equal(outcome, 'left');
  assert.equal(authChecks, 0);
});

test('項目20: reload が auth を返す前に画面を離れたら left を優先する', async () => {
  let current = true;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 1, wait: noWait, isCurrent: () => current,
    fetchHistory: async () => savedAnswer,
    reload: async () => { current = false; return 'auth'; },
    isAuthError: () => assert.fail('auth 結果だけなら例外判定しない'),
  });
  assert.equal(outcome, 'left');
});

test('続き 1: 読み込み直しが後から開いた会話に追い越された（failed）あと、画面が手放していれば次の回で left になり、もう読み込み直さない', async () => {
  let current = true;
  let reloads = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 5, wait: noWait, isCurrent: () => current,
    fetchHistory: async () => savedAnswer,
    // 利用者が会話 B を開いた（detachStream）。A の読み込み直しは追い越され、画面に出さずに failed を返す
    reload: async () => { reloads += 1; current = false; return 'failed'; },
    isAuthError: () => false,
  });
  assert.equal(outcome, 'left');
  assert.equal(reloads, 1);
});

test('続き 2: 履歴の GET が応答もエラーも返さなくても、1 回ずつ時間切れで次の回へ進み、回数が尽きたら gave_up になる', async () => {
  let fetches = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 4, wait: noWait, isCurrent: () => true,
    fetchHistory: () => { fetches += 1; return never(); },
    reload: async () => assert.fail('回答は見つかっていない'),
    isAuthError: () => false,
    stepDeadline: noWait,
  });
  assert.equal(outcome, 'gave_up');
  assert.equal(fetches, 4);
});

test('続き 2: 全体の期限（isExpired）を過ぎたら、回数が残っていても gave_up で終わる（送信欄を止めたままにしない）', async () => {
  let fetches = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 30, wait: noWait, isCurrent: () => true,
    fetchHistory: () => { fetches += 1; return never(); },
    reload: async () => assert.fail('回答は見つかっていない'),
    isAuthError: () => false,
    stepDeadline: noWait,
    isExpired: () => fetches >= 3,
  });
  assert.equal(outcome, 'gave_up');
  assert.equal(fetches, 3);
});

test('続き 2: 画面に出すための読み込み直しが返らなくても、時間切れで失敗とみなし次の回でやり直す', async () => {
  const results = [never(), never(), Promise.resolve('ok')];
  let reloads = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 5, wait: noWait, isCurrent: () => true,
    fetchHistory: async () => savedAnswer,
    reload: () => results[reloads++],
    isAuthError: () => false,
    stepDeadline: noWait,
  });
  assert.equal(outcome, 'recovered');
  assert.equal(reloads, 3);
  // 時間切れの後に失敗が届いても、取り扱われない拒否にならない
  const late = recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 1, wait: noWait, isCurrent: () => true,
    fetchHistory: () => new Promise((_, reject) => setImmediate(() => reject(new Error('late')))),
    reload: async () => 'ok', isAuthError: () => false, stepDeadline: noWait,
  });
  assert.equal(await late, 'gave_up');
  await new Promise((resolve) => setImmediate(resolve));
});

test('続き 6: 時間切れになった読み込み直しには、次の回を待たずに「打ち切られた」と伝える', async () => {
  const flags = [];
  const seenAtWait = [];
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 3,
    // 待ち時間に入るたびに、それまでの読み込み直しが打ち切られているかを見る
    wait: async () => { seenAtWait.push(flags.map((isAbandoned) => isAbandoned())); },
    isCurrent: () => true,
    fetchHistory: async () => savedAnswer,
    reload: (isAbandoned) => {
      assert.equal(isAbandoned(), false); // 始めた時点では有効
      flags.push(isAbandoned);
      return flags.length === 1 ? never() : Promise.resolve('ok'); // 1 回目の GET は返らない
    },
    isAuthError: () => false,
    stepDeadline: noWait,
  });
  assert.equal(outcome, 'recovered');
  // 2 回目の待ち時間（1 回目が時間切れになった直後。次の読み込み直しはまだ始まっていない）で、1 回目はもう打ち切られている
  assert.deepEqual(seenAtWait, [[], [true]]);
});

test('続き 4: 画面に出すための読み込み直しが認証切れ（auth）なら、もう取りに行かずにその場で終わる', async () => {
  let fetches = 0;
  let reloads = 0;
  const outcome = await recoverSavedAnswer({
    clientRequestId: ANSWER_ID, attempts: 5, wait: noWait, isCurrent: () => true,
    fetchHistory: async () => { fetches += 1; return savedAnswer; },
    reload: async () => { reloads += 1; return 'auth'; },
    isAuthError: () => false,
  });
  assert.equal(outcome, 'auth');
  assert.equal(fetches, 1);
  assert.equal(reloads, 1);
});

test('④ 新しい会話の 504: 直後の一覧に無かった会話が後から出たら、画面の一覧をもう一度新しくし、期限まで確かめ続ける', async () => {
  // 直後（基準）→ 2 回目まで無い → 3 回目に新しい会話が出る
  const lists = [['old'], ['old'], ['old'], ['old', 'new-session']];
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 12, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => lists[Math.min(reads++, lists.length - 1)],
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? ['old'] : ['old', 'new-session'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 2 });
  assert.equal(reads, 12); // 期限までの 12 回
  // すぐの 1 回と、新しい会話が出た時の 1 回だけ（途中の確認では画面の一覧を読み込み直さない）
  assert.equal(refreshes, 2);
});

test('続き 3: 別のタブの会話 B が先に一覧に出ても終えず、今回の会話 A が後から出た時にも一覧を新しくする', async () => {
  const lists = [['old'], ['old', 'B'], ['old', 'B'], ['old', 'B', 'A']];
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 6, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => lists[Math.min(reads++, lists.length - 1)],
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? ['old'] : refreshes === 2 ? ['old', 'B'] : ['old', 'B', 'A'];
    },
    isAuthError: () => false,
  });
  // すぐの 1 回・B が出た時・A が出た時。同じ一覧が続く間は新しくしない
  assert.deepEqual(result, { outcome: 'finished', refreshes: 3 });
});

test('④ 新しい会話が出ないまま尽きる・別の会話へ移る・認証切れでは、一覧の確かめ直しを止める', async () => {
  let refreshes = 0;
  const base = { wait: noWait, refresh: async () => { refreshes += 1; return ['old']; }, isAuthError: () => false };
  assert.deepEqual(await refreshSessionsWhileWaiting({
    ...base, attempts: 3, isCurrent: () => true, listSessionIds: async () => ['old'],
  }), { outcome: 'finished', refreshes: 1 });
  assert.equal(refreshes, 1);
  let current = true;
  let reads = 0;
  assert.equal((await refreshSessionsWhileWaiting({
    ...base, attempts: 12, isCurrent: () => current,
    listSessionIds: async () => { reads += 1; if (reads === 2) current = false; return ['old', `s${reads}`]; },
  })).outcome, 'left');
  const expired = Object.assign(new Error('401'), { status: 401 });
  assert.equal((await refreshSessionsWhileWaiting({
    ...base, attempts: 3, isCurrent: () => true,
    listSessionIds: async () => { throw expired; }, isAuthError: (err) => err === expired,
  })).outcome, 'auth');
  // 最初の確認が一時的に失敗したときは、次の確認を基準にする（基準が無いまま「新しい会話」と読まない）
  refreshes = 0;
  reads = 0;
  assert.deepEqual(await refreshSessionsWhileWaiting({
    ...base, attempts: 3, isCurrent: () => true,
    listSessionIds: async () => { reads += 1; if (reads === 1) throw new Error('500'); return ['old']; },
  }), { outcome: 'finished', refreshes: 1 });
});

test('項目32: 初回refresh前に画面を離れていたらrefreshしない', async () => {
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => false,
    listSessionIds: async () => { reads += 1; return ['old']; },
    refresh: async () => { refreshes += 1; return ['old']; },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'left', refreshes: 0 });
  assert.equal(reads, 0);
});

test('初回refreshで認証切れを検出したら一覧ID取得を始めない', async () => {
  const events = [];
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => { events.push('read'); return ['old']; },
    refresh: async () => { events.push('refresh'); refreshes += 1; return 'auth'; },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'auth', refreshes: 1 });
  assert.deepEqual(events, ['refresh']);
  assert.equal(refreshes, 1);
});

test('項目42: 一覧の更新失敗は同じ新規IDを次の回で再試行し、実際に表示したIDだけを既知にする', async () => {
  const lists = [['old'], ['old', 'new-a', 'new-b'], ['old', 'new-a', 'new-b'], ['old', 'new-a', 'new-b']];
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => lists[Math.min(reads++, lists.length - 1)],
    refresh: async () => {
      refreshes += 1;
      if (refreshes === 1) return ['old'];
      if (refreshes === 2) return 'failed';
      return ['old', 'new-a', 'new-b'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 3 });
  assert.equal(reads, 3);
});

test('項目42: 初回一覧にあっても画面に反映されなかったIDは、部分更新後も再試行する', async () => {
  const lists = [['a', 'b'], ['a', 'b'], ['a', 'b']];
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 2, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => lists[Math.min(reads++, lists.length - 1)],
    refresh: async () => {
      refreshes += 1;
      return refreshes < 3 ? ['a'] : ['a', 'b'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 3 });
  assert.equal(reads, 2);
});

test('項目43: 最初の再確認が失敗しても、次のID確認で新しい会話を拾う', async () => {
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => {
      reads += 1;
      if (reads === 1) throw new Error('temporary list failure');
      return reads === 2 ? ['old', 'visible'] : ['old', 'visible', 'new'];
    },
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? ['old', 'visible'] : ['old', 'visible', 'new'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 2 });
  assert.equal(reads, 3);
});

test('項目43: 即時refreshが空でも、次に出たIDを画面へ反映する', async () => {
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 1, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => { reads += 1; return ['new']; },
    refresh: async () => { refreshes += 1; return refreshes === 1 ? [] : ['new']; },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 2 });
});

test('項目43: 初回refreshの失敗を再試行し、同じIDの再表示では余分な更新をしない', async () => {
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => ['old'],
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? 'failed' : ['old'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 2 });
});

test('項目43: 初回refreshの例外・時間切れは再試行し、認証切れはその場で終わる', async () => {
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 2, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => { reads += 1; return ['old']; },
    refresh: async () => {
      refreshes += 1;
      if (refreshes === 1) throw new Error('temporary refresh failure');
      if (refreshes === 2) return never();
      return ['old'];
    },
    isAuthError: () => false,
    stepDeadline: noWait,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 3 });
  const expired = Object.assign(new Error('401'), { status: 401 });
  let authRefreshes = 0;
  assert.deepEqual(await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => ['old'],
    refresh: async () => { authRefreshes += 1; return 'auth'; },
    isAuthError: () => false,
  }), { outcome: 'auth', refreshes: 1 });
  assert.equal(authRefreshes, 1);
  let thrownAuthRefreshes = 0;
  assert.deepEqual(await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => ['old'],
    refresh: async () => { thrownAuthRefreshes += 1; throw expired; },
    isAuthError: (err) => err === expired,
  }), { outcome: 'auth', refreshes: 1 });
  assert.equal(thrownAuthRefreshes, 1);
});

test('項目43: 別モードでrefreshをskipした場合はseenに加えず、表示できる回で更新する', async () => {
  let reads = 0;
  let refreshes = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 2, wait: noWait, isCurrent: () => true,
    listSessionIds: async () => { reads += 1; return ['old', 'new']; },
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? 'skipped' : ['old', 'new'];
    },
    isAuthError: () => false,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 2 });
  assert.equal(reads, 2);
});

test('期限直前に始めたID確認は期限後に返っても新規IDを画面へ反映する', async () => {
  let release;
  let reads = 0;
  let refreshes = 0;
  let shouldContinue = true;
  let announceRead;
  const readStarted = new Promise((resolve) => { announceRead = resolve; });
  const pendingIds = new Promise((resolve) => { release = resolve; });
  const result = refreshSessionsWhileWaiting({
    attempts: 2, wait: noWait, isCurrent: () => true,
    shouldContinue: () => shouldContinue,
    listSessionIds: () => {
      reads += 1;
      if (reads === 2) announceRead();
      return reads === 1 ? Promise.resolve(['old']) : reads === 2 ? pendingIds : Promise.resolve(['old', 'new']);
    },
    refresh: async () => {
      refreshes += 1;
      return refreshes === 1 ? ['old'] : ['old', 'new'];
    },
    isAuthError: () => false,
  });
  await readStarted;
  shouldContinue = false;
  release(['old', 'new']);
  assert.deepEqual(await result, { outcome: 'finished', refreshes: 2 });
});

test('続き 2: 会話一覧の確認が返らなくても、時間切れで次の回へ進み、期限で終わる', async () => {
  let reads = 0;
  const result = await refreshSessionsWhileWaiting({
    attempts: 3, wait: noWait, isCurrent: () => true,
    listSessionIds: () => { reads += 1; return never(); },
    refresh: never,
    isAuthError: () => false,
    stepDeadline: noWait,
  });
  assert.deepEqual(result, { outcome: 'finished', refreshes: 4 });
  assert.equal(reads, 3);
});

// --- 画面側の計測（POST /chat/client-timing） ---

import {
  buildClientTimingBody, clientTimingEnabled, createClientTimingRecorder, sendClientTiming,
} from '../src/lib/rag-stream.mjs';

const TIMING_ID = '77777777-7777-4777-8777-777777777777';

/** 時刻を手で進める記録器。events を 1 件ずつ状態に重ね、その都度「描いた」とみなす */
function replayWithClock(events) {
  let clock = 1000;
  const recorder = createClientTimingRecorder(1000, () => clock);
  let state = initialStreamState();
  clock += 5;
  recorder.mark('httpStart');
  for (const [event, data] of events) {
    clock += 10;
    state = reduceStreamEvent(state, { event, data });
    recorder.markRendered(state);
    if (event === 'done') recorder.mark('done');
  }
  return { state, marks: recorder.marks() };
}

test('計測: フラグは on のときだけ（未設定・ほかの値はオフ）', () => {
  assert.equal(clientTimingEnabled('on'), true);
  for (const value of [undefined, '', 'true', 'ON', 'admin', 'off']) assert.equal(clientTimingEnabled(value), false);
});

test('計測: 注記あり（notice の delta → 生成本文の delta）では、② は生成本文の時点になり hadNotice が true', () => {
  const { state, marks } = replayWithClock([
    ['stage', { key: 'accepted', sessionId: 's1' }],
    ['delta', { text: '機種が未指定です。', kind: 'notice' }],
    ['delta', { text: '溝の幅は' }],
    ['done', { content: '機種が未指定です。溝の幅は', responseType: 'pages' }],
  ]);
  // 表示する本文の組み立ては今までどおり（注記もつなぐ）
  assert.equal(state.text, '機種が未指定です。溝の幅は');
  assert.equal(state.hadNotice, true);
  assert.deepEqual(marks, { httpStart: 5, accepted: 15, firstAnswerText: 35, done: 45 });
});

test('計測: 注記なしでは、② は最初の delta の時点になり hadNotice が false', () => {
  const { state, marks } = replayWithClock([
    ['stage', { key: 'accepted' }],
    ['delta', { text: '溝の幅は' }],
    ['delta', { text: '10 mm' }],
    ['done', { content: '溝の幅は10 mm', responseType: 'pages' }],
  ]);
  assert.equal(state.hadNotice, false);
  assert.equal(marks.firstAnswerText, 25);
});

test('計測（今の限界）: kind を付けない古い Lambda では、注記も生成本文として数えられる', () => {
  const { state, marks } = replayWithClock([
    ['stage', { key: 'accepted' }],
    ['delta', { text: '機種が未指定です。' }], // 古い Lambda は注記にも kind を付けない
    ['delta', { text: '溝の幅は' }],
    ['done', { content: '機種が未指定です。溝の幅は' }],
  ]);
  assert.equal(state.hadNotice, false);
  assert.equal(marks.firstAnswerText, 25); // 注記の時点
});

test('計測: 聞き返し・該当なし（delta なしで done）では、② が null', () => {
  for (const responseType of ['clarify', 'not_found']) {
    const { state, marks } = replayWithClock([
      ['stage', { key: 'accepted' }],
      ['done', { content: '症状を教えてください', responseType }],
    ]);
    const body = buildClientTimingBody({ clientRequestId: TIMING_ID, outcome: 'done', responseType, hadNotice: state.hadNotice, marks });
    assert.equal(body.firstAnswerTextMs, null, responseType);
    assert.equal(body.acceptedMs, 15);
    assert.equal(body.doneMs, 25);
    assert.equal(body.responseType, responseType);
  }
});

test('計測: 同じ時点は最初の 1 回だけ覚える（後の描画で動かない）', () => {
  let clock = 0;
  const recorder = createClientTimingRecorder(0, () => clock);
  const accepted = reduceStreamEvent(initialStreamState(), { event: 'stage', data: { key: 'accepted' } });
  clock = 7;
  recorder.markRendered(accepted);
  clock = 30;
  recorder.markRendered(accepted);
  assert.deepEqual(recorder.marks(), { accepted: 7 });
});

test('計測: 本文の時点は整数に丸め、範囲外（負数・600000 超）・未計測は null。決めたキーだけを持つ', () => {
  const body = buildClientTimingBody({
    clientRequestId: TIMING_ID,
    outcome: 'done',
    responseType: 'pages',
    hadNotice: true,
    marks: { httpStart: 12.4, accepted: -3, firstAnswerText: 600000.4, done: 600001 },
    query: '質問', sessionId: 's1', userId: 'u1',
  });
  assert.deepEqual(body, {
    clientRequestId: TIMING_ID,
    transport: 'stream',
    outcome: 'done',
    responseType: 'pages',
    hadNotice: true,
    httpStartMs: 12,
    acceptedMs: null,
    firstAnswerTextMs: 600000,
    doneMs: null,
  });
  // -0.4 は 0（-0 にしない）、NaN・文字列は null
  const edge = buildClientTimingBody({
    clientRequestId: TIMING_ID, outcome: 'stopped', marks: { httpStart: -0.4, accepted: Number.NaN, done: '5' },
  });
  assert.equal(Object.is(edge.httpStartMs, 0), true);
  assert.equal(edge.acceptedMs, null);
  assert.equal(edge.doneMs, null);
  for (const key of ['httpStartMs', 'acceptedMs', 'firstAnswerTextMs', 'doneMs']) {
    assert.ok(edge[key] === null || Number.isInteger(edge[key]), key);
  }
  // hadNotice は必ず真偽、responseType は決めた値か null
  assert.equal(edge.hadNotice, false);
  assert.equal(edge.responseType, null);
  assert.equal(buildClientTimingBody({ clientRequestId: TIMING_ID, outcome: 'done', responseType: 'research', hadNotice: null }).hadNotice, false);
  assert.equal(buildClientTimingBody({ clientRequestId: TIMING_ID, outcome: 'done', responseType: 'research' }).responseType, null);
  // 送れない入力は送らない
  assert.equal(buildClientTimingBody({ clientRequestId: 'x', outcome: 'done' }), null);
  assert.equal(buildClientTimingBody({ clientRequestId: TIMING_ID, outcome: 'aborted' }), null);
});

test('計測の送信は投げっぱなし: keepalive で 1 回 POST し、失敗（reject・例外）は外へ出さない', async () => {
  const sent = [];
  const body = buildClientTimingBody({ clientRequestId: TIMING_ID, outcome: 'done' });
  sendClientTiming({ url: 'https://chat.invalid/chat/client-timing', token: 'T', body, fetchImpl: (url, init) => { sent.push({ url, init }); return Promise.reject(new TypeError('x')); } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(sent[0].init.keepalive, true);
  assert.equal(sent[0].init.headers.Authorization, 'Bearer T');
  assert.deepEqual(JSON.parse(sent[0].init.body), body);
  assert.doesNotThrow(() => sendClientTiming({ url: 'u', token: 'T', body, fetchImpl: () => { throw new Error('sync'); } }));
  await new Promise((resolve) => setImmediate(resolve)); // 取り扱われない拒否にならない
});

test('計測: done の時点は、done を反映した描画で決まり、その後の mark(done)（応答の終端）で動かない', () => {
  let clock = 0;
  const recorder = createClientTimingRecorder(0, () => clock);
  let state = reduceStreamEvent(initialStreamState(), { event: 'stage', data: { key: 'accepted' } });
  clock = 100;
  recorder.markRendered(state);
  state = reduceStreamEvent(state, { event: 'done', data: { content: '全文', responseType: 'pages' } });
  clock = 1000;
  recorder.markRendered(state); // done を反映した最初の描画
  clock = 10000;
  recorder.mark('done'); // 応答の接続が終わった（安全網）
  recorder.markRendered(state); // その後の描画
  assert.deepEqual(recorder.marks(), { accepted: 100, done: 1000 });
  // 描画より前に接続が終わったときは、安全網の mark(done) で決まる
  const early = createClientTimingRecorder(0, () => clock);
  early.mark('done');
  assert.deepEqual(early.marks(), { done: 10000 });
});
