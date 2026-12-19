import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as streamLib from '../src/lib/rag-stream.mjs';
import * as sendErrorLib from '../src/lib/chat-send-error.mjs';

const SLOW_LABEL = '資料を探しています。しばらく使われていなかったときは、最初の検索に 20 秒ほどかかることがあります。このタブを開いたままなら、ほかのタブで作業していても検索は続きます';

// useRagStream を、React と通信の代わりの小さな土台で動かす。
// ストリームは、テストが送るイベントをそのまま画面の処理へ渡し、finish() で終わる。
function mountStream() {
  const source = readFileSync(new URL('../src/hooks/useRagStream.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const timers = new Map();
  let timerId = 0;
  let messages = [];
  const stream = { onEvent: null, finish: null };
  const fakeLib = {
    ...streamLib,
    readRagStream: ({ onEvent }) => new Promise((resolve) => {
      stream.onEvent = onEvent;
      stream.finish = (outcome, extra = {}) => resolve({ outcome, ...extra });
    }),
  };
  const react = {
    useState: (initial) => [initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useEffect: (effect) => { effect(); },
  };
  const moduleObject = { exports: {} };
  vm.runInNewContext(outputText, {
    module: moduleObject, exports: moduleObject.exports,
    require: (name) => ({
      react, axios: {}, '@/lib/rag-stream.mjs': fakeLib, '@/lib/chat-send-error.mjs': sendErrorLib,
    })[name],
    setTimeout: (fn, ms) => { timerId += 1; timers.set(timerId, { fn, ms }); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
    requestAnimationFrame: (fn) => { fn(); return 0; }, // すぐ描く（0 を返すと次のイベントも描く）
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    crypto: { randomUUID: () => 'u1' }, AbortController,
    process: { env: {} }, // 画面側の計測（#255）は環境変数で切る。ここでは測らない
  });
  const hook = moduleObject.exports.useRagStream({
    apiUrl: 'https://api', chatApiUrl: 'https://chat', ragMode: 'normal', messages: [],
    setMessages: (update) => { messages = typeof update === 'function' ? update(messages) : update; },
    currentSession: 's1', setCurrentSession: () => {}, setError: () => {}, setLoading: () => {},
    getAuthToken: async () => 't', handleAuthenticationError: () => false,
    fetchSessions: async () => {}, fetchSessionMessages: async () => {}, onModelFromQuestion: () => {},
  });
  const running = hook.runStream({ query: 'q' }, 't', 'm1');
  return {
    timers, running,
    label: () => messages.find((m) => m.clientKey === 'stream-u1')?.stream?.label,
    send: (event, data) => stream.onEvent({ event, data }),
    finish: (outcome, extra) => stream.finish(outcome, extra),
    hasAnswerRow: () => messages.some((m) => m.clientKey === 'stream-u1'),
    fire: () => { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } },
  };
}

test('検索の段階が 5 秒を超えたら、「資料を探しています」に待ちの案内を足す', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'accepted', sessionId: 's1' });
  assert.equal(s.timers.size, 0, '検索が始まるまでは数えない');
  s.send('stage', { key: 'search', state: 'start' });
  assert.equal(s.label(), '資料を探しています');
  assert.equal(s.timers.size, 1);
  assert.equal([...s.timers.values()][0].ms, streamLib.STREAM_SEARCH_SLOW_AFTER_MS);
  s.fire();
  assert.equal(s.label(), SLOW_LABEL);
  s.send('stage', { key: 'search', state: 'done', count: 4 });
  s.send('stage', { key: 'answer', state: 'start' });
  assert.equal(s.label(), '4 件の資料から回答を作っています', '回答を作り始めたら案内は消える');
  s.finish('aborted');
  await s.running;
});

test('検索が 5 秒より前に終われば、案内は出さない', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'search', state: 'start' });
  s.send('stage', { key: 'search', state: 'done', count: 2 });
  s.send('stage', { key: 'answer', state: 'start' });
  s.fire(); // 5 秒の時点ではもう回答を作っている
  assert.equal(s.label(), '2 件の資料から回答を作っています');
  s.finish('aborted');
  await s.running;
});

test('ストリームが終わったら、数えていた時間を捨てる', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'search', state: 'start' });
  assert.equal(s.timers.size, 1);
  s.finish('aborted');
  await s.running;
  assert.equal(s.timers.size, 0);
});

test('案内が出た後に「止める」を押したら、案内は残らない', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'accepted', sessionId: 's1' });
  s.send('stage', { key: 'search', state: 'start' });
  s.fire();
  assert.equal(s.label(), SLOW_LABEL);
  s.finish('aborted');
  assert.equal(await s.running, 'handled');
  assert.equal(s.hasAnswerRow(), true, '届いた分の行は残る');
  assert.equal(s.label(), '', '止めた後の行に、検索の待ちの案内は出ない');
  assert.equal(s.timers.size, 0);
});

test('案内は検索の段階だけのもの。止めた・途切れた・届いたか分からない・時間切れの状態には出ない', () => {
  const searching = streamLib.reduceStreamEvent(
    streamLib.initialStreamState(), { event: 'stage', data: { key: 'search', state: 'start' } });
  const slow = streamLib.markSearchSlow(searching);
  assert.equal(streamLib.streamStatusLabel(slow), SLOW_LABEL);
  for (const finished of [
    streamLib.markStopped(slow), streamLib.markInterrupted(slow), streamLib.markUnconfirmed(slow),
    streamLib.markTimedOut(slow, 's1'),
  ]) {
    assert.equal(streamLib.streamStatusLabel(finished).includes('20 秒'), false, finished.phase);
    assert.equal(String(streamLib.streamNotice(finished) ?? '').includes('最初の検索'), false, finished.phase);
    // 終わった後に 5 秒の時点が来ても、状態は変わらない
    assert.equal(streamLib.markSearchSlow(finished), finished, finished.phase);
  }
});

test('同期へ切り替える時（対象の外・経路が無い）は、ストリームの行ごと消え、数えている時間も無い', async () => {
  for (const extra of [
    { status: 403, body: { code: 'StreamingNotAllowed' } },
    { status: 403, body: { message: 'Missing Authentication Token' } },
  ]) {
    const s = mountStream();
    await Promise.resolve();
    assert.equal(s.label(), '質問を受け付けました');
    s.finish('http_error', extra);
    assert.equal(await s.running, 'fallback');
    assert.equal(s.hasAnswerRow(), false, '同期の送信に任せるので、ストリームの行は残さない');
    assert.equal(s.timers.size, 0);
  }
});

test('検索が 5 秒より前に終わったら、回答を作り始める前の待ちで 5 秒を超えても案内は出さない（該当なし）', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'accepted', sessionId: 's1' });
  s.send('stage', { key: 'search', state: 'start' });
  assert.equal(s.timers.size, 1);
  s.send('stage', { key: 'search', state: 'done', count: 0 }); // 4 秒で検索が終わった。該当なしは answer start が来ない
  assert.equal(s.timers.size, 0, '検索が終わったら数えるのをやめる');
  s.fire(); // 5 秒の時点（履歴の保存中）
  assert.equal(s.label(), '資料を探しています');
  s.send('done', { content: '見つかりませんでした', sessionId: 's1' });
  s.finish('done');
  assert.equal(await s.running, 'handled');
  assert.equal(s.label(), '');
});

test('案内が出た後に検索が終わったら、回答を作り始める前でも案内は消える', async () => {
  const s = mountStream();
  await Promise.resolve();
  s.send('stage', { key: 'search', state: 'start' });
  s.fire();
  assert.equal(s.label(), SLOW_LABEL);
  s.send('stage', { key: 'search', state: 'done', count: 3 });
  assert.equal(s.label(), '資料を探しています');
  s.finish('aborted');
  await s.running;
});

test('検索が終わった後は、markSearchSlow は状態を変えない', () => {
  const searching = streamLib.reduceStreamEvent(
    streamLib.initialStreamState(), { event: 'stage', data: { key: 'search', state: 'start' } });
  const done = streamLib.reduceStreamEvent(
    streamLib.markSearchSlow(searching), { event: 'stage', data: { key: 'search', state: 'done', count: 0 } });
  assert.equal(done.phase, 'searching');
  assert.equal(done.searchSlow, false);
  assert.equal(streamLib.markSearchSlow(done), done);
  assert.equal(streamLib.streamStatusLabel(done), '資料を探しています');
});
