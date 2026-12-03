import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSseParser, initialStreamState, isFinished, markInterrupted, markStopped, markUnconfirmed,
  readRagStream, reduceStreamEvent, streamNotice, streamStatusLabel,
} from '../src/lib/rag-stream.mjs';

// サーバー（lambda/rag/rag-function/stream_events.py の format_event）と同じ形
const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const PING = ': ping\n\n';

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
