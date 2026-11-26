import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as ragStream from '../src/lib/rag-stream.mjs';

// useRagStream（hooks/useRagStream.ts）と画面のつなぎを、React を使わずに確かめる（#255 レビュー ①〜④）。
// TypeScript を変換して vm で動かし、react・axios・待ち時間を差し替える（chat-auth-expiry.test.mjs と同じやり方）。
const source = readFileSync(new URL('../src/hooks/useRagStream.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
});

const TIMED_OUT_RECOVERING = '回答の作成に時間がかかっています。保存された回答を確認しています';
const TIMED_OUT_GAVE_UP = '回答が画面に届きませんでした。少し待ってからこの会話を開き直し、回答が保存されているか確認してください';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(rounds = 400) {
  for (let i = 0; i < rounds; i += 1) await tick();
}

/**
 * フックを 1 回呼び、状態の変化（setter の呼び出し）を記録する。
 * get(url) は axios.get の代わり。fetchSessionMessages は画面と同じく、最初に detachStream を呼ぶ。
 * reloadResults は読み込み直しの結果（'ok' / 'failed' / 'auth'、または結果を返す関数）を呼ばれた順に並べる。
 * 待ち時間のうち 1 回の確認の時間切れ（12 秒）は自動では進めず、fireSlowTimers() で進める。
 */
function loadHook({ get, reloadResults = ['ok'], currentSession = 'session-A', readRagStream } = {}) {
  const slots = [];
  const react = {
    useState(init) {
      const slot = { value: typeof init === 'function' ? init() : init, history: [] };
      slots.push(slot);
      return [slot.value, (value) => { slot.value = value; slot.history.push(value); }];
    },
    useRef: (value) => ({ current: value }),
  };
  const calls = { get: [], configs: [], reloads: [], reloadArgs: [], sessions: 0, errors: [] };
  const axios = {
    __esModule: true,
    default: { get: async (url, config) => { calls.get.push(url); calls.configs.push(config); return get(url, config); } },
  };
  const slowTimers = [];
  const lib = readRagStream ? { ...ragStream, readRagStream } : ragStream;
  const moduleObject = { exports: {} };
  const context = {
    module: moduleObject, exports: moduleObject.exports,
    require: (name) => ({ react, axios, '@/lib/rag-stream.mjs': lib })[name],
    setTimeout: (fn, ms) => { if (ms >= 10000) slowTimers.push(fn); else setImmediate(fn); },
    crypto: globalThis.crypto, performance, requestAnimationFrame: (fn) => setImmediate(fn), cancelAnimationFrame() {},
    AbortController, Error,
  };
  vm.runInNewContext(outputText, context);
  let messages = [{ id: 'u1', role: 'user', content: '質問 A' }];
  let hook;
  const options = {
    apiUrl: 'https://rag.invalid', chatApiUrl: 'https://chat.invalid', ragMode: 'normal',
    messages, currentSession,
    setMessages: (update) => { messages = typeof update === 'function' ? update(messages) : update; },
    setCurrentSession() {}, setError: (message) => calls.errors.push(message), setLoading() {},
    getAuthToken: async () => 'synthetic-token',
    handleAuthenticationError: (err) => err?.status === 401,
    fetchSessions: async () => { calls.sessions += 1; },
    fetchSessionMessages: (sessionId, _mode, fromRecovery) => {
      hook.detachStream(); // 画面の fetchSessionMessages と同じく、最初の await より前に呼ぶ
      calls.reloads.push(sessionId);
      calls.reloadArgs.push(fromRecovery);
      const planned = reloadResults[Math.min(calls.reloads.length - 1, reloadResults.length - 1)];
      return Promise.resolve(typeof planned === 'function' ? planned(hook) : planned).then((result) => {
        if (result === 'ok') messages = [{ id: 'u1', role: 'user', content: '質問 A' }, { id: 'a1', role: 'assistant', content: '保存された回答' }];
        return result;
      });
    },
    onModelFromQuestion() {},
  };
  hook = moduleObject.exports.useRagStream(options);
  // useState の順: streamActive, recovering, 画面の世代
  const fireSlowTimers = () => { for (const fn of slowTimers.splice(0)) fn(); };
  return { hook, calls, fireSlowTimers, recovering: slots[1], notices: () => Array.from(messages, (m) => m.stream?.notice).filter(Boolean), messages: () => messages };
}

const answerFor = (id) => ({ data: { messages: [{ role: 'user', content: '質問 A' }, { role: 'assistant', content: '回答', clientRequestId: id }] } });

test('① 会話 A で送った同期の質問が、会話 B へ移った後に 504 になっても、B に案内を足さず A へ引き戻さない', async () => {
  const { hook, calls, messages, recovering } = loadHook({ get: async (url) => answerFor(url) });
  const sentInA = hook.issueRequestId();
  hook.detachStream(); // 会話 B を開いた（fetchSessionMessages(B) / 新しい会話）
  const before = messages();
  assert.equal(hook.recoverTimedOut(504, sentInA), true); // エラーにはしない
  await settle(20);
  assert.equal(messages(), before); // 案内を足さない
  assert.deepEqual(calls.get, []); // 読み直さない
  assert.deepEqual(calls.reloads, []); // A を開き直さない
  assert.equal(calls.sessions, 1); // 会話の一覧だけ読み込み直す
  assert.equal(recovering.history.includes(true), false);
});

test('① 同じ会話にいる間の 504 は、案内を出して読み直す（ID を作った後に画面が変わっていない）', async () => {
  let id;
  const { hook, calls, notices } = loadHook({ get: async () => answerFor(id) });
  id = hook.issueRequestId();
  assert.equal(hook.recoverTimedOut(504, id), true);
  assert.deepEqual(notices(), [TIMED_OUT_RECOVERING]);
  await settle();
  assert.deepEqual(calls.reloads, ['session-A']);
  // 504 でなければ何もしない
  assert.equal(hook.recoverTimedOut(500, hook.issueRequestId()), false);
});

test('② 同期の 504 の読み直し中は recovering が true、回答が見つかったら false に戻る', async () => {
  let id;
  let polls = 0;
  const { hook, recovering } = loadHook({ get: async () => { polls += 1; return polls < 3 ? { data: { messages: [] } } : answerFor(id); } });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  assert.equal(recovering.value, true);
  await settle();
  assert.equal(recovering.value, false);
  assert.deepEqual(recovering.history, [true, false]);
});

test('② 読み直し中に会話を切り替えたら、読み直しを手放して recovering を false に戻し、元の会話を開き直さない', async () => {
  let id;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { hook, calls, recovering } = loadHook({ get: async () => { await gate; return answerFor(id); } });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(5);
  assert.equal(recovering.value, true);
  hook.detachStream(); // 別の会話を開いた・新しい会話を始めた
  assert.equal(recovering.value, false);
  release();
  await settle();
  assert.deepEqual(calls.reloads, []);
  assert.equal(recovering.value, false);
});

test('② 読み直しの出口（回数が尽きた・認証切れ）でも recovering を false に戻す', async () => {
  const gaveUp = loadHook({ get: async () => ({ data: { messages: [] } }) });
  gaveUp.hook.recoverTimedOut(504, gaveUp.hook.issueRequestId());
  await settle(1000);
  assert.equal(gaveUp.recovering.value, false);
  assert.deepEqual(gaveUp.notices(), [TIMED_OUT_GAVE_UP]);
  assert.equal(gaveUp.calls.get.length, 30);

  const expired = loadHook({ get: async () => { throw Object.assign(new Error('401'), { status: 401 }); } });
  expired.hook.recoverTimedOut(504, expired.hook.issueRequestId());
  await settle();
  assert.equal(expired.recovering.value, false);
  assert.equal(expired.calls.get.length, 1);
});

test('② ストリーミングの途切れ・受付未確認の読み直しでも recovering が true になり、終われば false に戻る', async () => {
  for (const outcome of ['interrupted', 'unconfirmed']) {
    const id = globalThis.crypto.randomUUID();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { hook, recovering, calls } = loadHook({
      get: async () => { await gate; return answerFor(id); },
      readRagStream: async () => ({ outcome }),
    });
    const running = hook.runStream({ clientRequestId: id }, 'synthetic-token', 'u1');
    await settle(5);
    assert.equal(recovering.value, true, outcome);
    release();
    assert.equal(await running, 'handled');
    assert.equal(recovering.value, false, outcome);
    assert.deepEqual(calls.reloads, ['session-A'], outcome);
  }
});

test('③ 回答を見つけた直後の読み込み直しが失敗したら、確認中のまま終わらず次の回でやり直す', async () => {
  let id;
  const { hook, calls, notices, recovering } = loadHook({ get: async () => answerFor(id), reloadResults: ['failed', 'ok'] });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle();
  assert.deepEqual(calls.reloads, ['session-A', 'session-A']);
  assert.equal(notices().includes(TIMED_OUT_RECOVERING), false);
  assert.equal(recovering.value, false);
});

test('③ 読み込み直しが最後まで失敗したら、「確認しています」を「読み直せなかった」の案内に替える', async () => {
  let id;
  const { hook, calls, notices, recovering } = loadHook({ get: async () => answerFor(id), reloadResults: ['failed'] });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(1000);
  assert.equal(calls.reloads.length, 30);
  assert.deepEqual(notices(), [TIMED_OUT_GAVE_UP]);
  assert.equal(recovering.value, false);
});

test('④ 新しい会話の 504 は、後から一覧に出た会話を拾い、期限まで一覧を確かめ直す（送信は止めない）', async () => {
  let listReads = 0;
  const { hook, calls, notices, recovering } = loadHook({
    currentSession: null,
    get: async (url) => {
      assert.match(url, /\/chat\/sessions$/u);
      listReads += 1;
      return { data: { sessions: listReads < 4 ? [{ sessionId: 'old' }] : [{ sessionId: 'old' }, { sessionId: 'new-session' }] } };
    },
  });
  hook.recoverTimedOut(504, hook.issueRequestId());
  // 新しい会話は ID が画面に無いので、案内は最初から「一覧で確かめる」
  assert.deepEqual(notices(), ['回答が画面に届きませんでした。少し待ってから、左の会話一覧に今回の会話があるか確認してください']);
  await settle();
  assert.equal(listReads, 13); // 基準の 1 回と、期限までの 12 回（新しい会話が出ても終えない）
  assert.equal(calls.sessions, 2); // すぐの 1 回と、新しい会話が出た時の 1 回
  assert.equal(recovering.history.includes(true), false);
});

test('④ 新しい会話の一覧の確かめ直しは、別の会話へ移ったら止める。ストリーミングの受付未確認（会話 ID 無し）も同じ', async () => {
  for (const path of ['sync', 'stream']) {
    let listReads = 0;
    const { hook, calls } = loadHook({
      currentSession: null,
      get: async () => { listReads += 1; return { data: { sessions: [{ sessionId: 'old' }] } }; },
      readRagStream: async () => ({ outcome: 'unconfirmed' }),
    });
    if (path === 'sync') hook.recoverTimedOut(504, hook.issueRequestId());
    else await hook.runStream({ clientRequestId: globalThis.crypto.randomUUID() }, 'synthetic-token', 'u1');
    await settle(20);
    assert.ok(listReads >= 2, path);
    assert.equal(calls.sessions, 1, path);
    hook.detachStream();
    const stoppedAt = listReads;
    await settle();
    assert.ok(listReads <= stoppedAt + 1, path); // 移った時に読んでいた 1 回を除き、それ以上読まない
    assert.equal(calls.sessions, 1, path);
  }
});

test('続き 1: 読み直しが画面に出すための GET を待っている間に会話 B を開いたら、A の読み込み直しは反映されず、読み直しは left で終わる', async () => {
  let id;
  const { hook, calls, notices, recovering } = loadHook({
    get: async () => answerFor(id),
    // A の GET を待つ間に利用者が B を開く（detachStream）。B が先に返り、A は追い越されて画面に出さない
    reloadResults: [async (current) => { await tick(); current.detachStream(); return 'failed'; }],
  });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle();
  assert.deepEqual(calls.reloads, ['session-A']); // もう取りに行かない
  assert.equal(calls.get.length, 1);
  assert.equal(notices().includes(TIMED_OUT_GAVE_UP), false); // B の画面に「読み直せなかった」を出さない
  assert.equal(recovering.value, false);
  assert.equal(calls.sessions, 0);
});

test('続き 2: 履歴の GET が応答もエラーも返さなくても、時間切れで回数が進み、尽きたら「読み直せなかった」に替わって recovering が false に戻る', async () => {
  const { hook, calls, notices, recovering, fireSlowTimers } = loadHook({ get: () => new Promise(() => {}) });
  hook.recoverTimedOut(504, hook.issueRequestId());
  for (let i = 0; i < 100 && recovering.value; i += 1) {
    await settle(5);
    fireSlowTimers();
  }
  await settle(5);
  assert.equal(calls.get.length, 30);
  assert.deepEqual(notices(), [TIMED_OUT_GAVE_UP]);
  assert.equal(recovering.value, false);
  // hook が自分で出す GET には上限を付ける
  assert.ok(calls.configs.every((config) => config.timeout === 10000));
});

test('続き 2: 画面に出すための読み込み直しが返らなくても、時間切れで次の回へ進む', async () => {
  let id;
  const { hook, calls, recovering, fireSlowTimers } = loadHook({
    get: async () => answerFor(id),
    reloadResults: [() => new Promise(() => {}), 'ok'],
  });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(20);
  assert.equal(recovering.value, true);
  fireSlowTimers();
  await settle();
  assert.deepEqual(calls.reloads, ['session-A', 'session-A']);
  assert.equal(recovering.value, false);
});

test('続き 3: 新しい会話の 504 の後、別のタブの会話 B が先に一覧に出ても確かめ続け、今回の会話 A が出た時にも一覧を新しくする', async () => {
  let listReads = 0;
  const lists = [['old'], ['old', 'B'], ['old', 'B'], ['old', 'B', 'A']];
  const { hook, calls } = loadHook({
    currentSession: null,
    get: async () => {
      const ids = lists[Math.min(listReads, lists.length - 1)];
      listReads += 1;
      return { data: { sessions: ids.map((sessionId) => ({ sessionId })) } };
    },
  });
  hook.recoverTimedOut(504, hook.issueRequestId());
  await settle();
  assert.equal(calls.sessions, 3); // すぐの 1 回・B が出た時・A が出た時
  assert.equal(listReads, 13);
  assert.ok(calls.configs.every((config) => config.timeout === 10000));
});

test('続き 4: 画面に出すための GET が認証切れなら、読み直しはその場で終わり、もう取りに行かない', async () => {
  let id;
  const { hook, calls, notices, recovering } = loadHook({ get: async () => answerFor(id), reloadResults: ['auth'] });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle();
  assert.deepEqual(calls.reloads, ['session-A']);
  assert.equal(calls.get.length, 1);
  assert.equal(notices().includes(TIMED_OUT_GAVE_UP), false); // ログインへ進むので「読み直せなかった」は出さない
  assert.equal(recovering.value, false);
});

test('続き 4: 読み直しからの読み込み直しは「読み直しからの呼び出し」と伝える（途中の一時的な失敗でエラーを出させない）', async () => {
  let id;
  const { hook, calls } = loadHook({ get: async () => answerFor(id), reloadResults: ['failed', 'ok'] });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle();
  assert.deepEqual(calls.reloadArgs, [true, true]);
  assert.deepEqual(calls.errors, []);
});
