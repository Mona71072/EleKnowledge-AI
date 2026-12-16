import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as ragStream from '../src/lib/rag-stream.mjs';
import * as chatSendError from '../src/lib/chat-send-error.mjs';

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
 * clientTiming は NEXT_PUBLIC_RAG_CLIENT_TIMING の値。計測の送信（sendClientTiming）は本物を使い、fetch だけを
 * timingFetch に差し替えて calls.timing に記録する。
 */
function loadHook({
  get = async () => ({ data: { sessions: [] } }), reloadResults = ['ok'], currentSession = 'session-A', readRagStream, clientTiming, ragMode = 'normal',
  timingFetch = async () => ({ ok: true, status: 200 }), onSleep,
} = {}) {
  const slots = [];
  const effects = [];
  const cleanups = [];
  const react = {
    useState(init) {
      const slot = { value: typeof init === 'function' ? init() : init, history: [] };
      slots.push(slot);
      return [slot.value, (value) => { slot.value = value; slot.history.push(value); }];
    },
    useRef: (value) => ({ current: value }),
    useEffect: (effect) => {
      effects.push(effect);
      const cleanup = effect();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
  };
  const calls = { get: [], configs: [], reloads: [], reloadModes: [], reloadArgs: [], sessions: 0, sessionModes: [], appliedSessions: 0, appliedSessionIds: [], sessionGuards: [], authChecks: [], visibleSessionIds: [], errors: [], timing: [] };
  const axios = {
    __esModule: true,
    default: { get: async (url, config) => {
      calls.get.push(url); calls.configs.push(config);
      const response = await get(url, config);
      if (Array.isArray(response?.data?.sessions)) calls.visibleSessionIds = response.data.sessions.map((session) => session.sessionId);
      return response;
    } },
  };
  const slowTimers = [];
  const lib = {
    ...ragStream,
    ...(readRagStream ? { readRagStream } : {}),
    sendClientTiming: (sendOptions) => ragStream.sendClientTiming({
      ...sendOptions,
      fetchImpl: (url, init) => { calls.timing.push({ url, init, body: JSON.parse(init.body) }); return timingFetch(url, init); },
    }),
  };
  const moduleObject = { exports: {} };
  const context = {
    module: moduleObject, exports: moduleObject.exports,
    require: (name) => ({ react, axios, '@/lib/rag-stream.mjs': lib, '@/lib/chat-send-error.mjs': chatSendError })[name],
    setTimeout: (fn, ms) => { if (ms >= 10000) slowTimers.push(fn); else { onSleep?.(ms); setImmediate(fn); } },
    crypto: globalThis.crypto, performance, requestAnimationFrame: (fn) => setImmediate(fn), cancelAnimationFrame() {},
    AbortController, Error,
    process: { env: { NEXT_PUBLIC_RAG_CLIENT_TIMING: clientTiming } },
  };
  vm.runInNewContext(outputText, context);
  let messages = [{ id: 'u1', role: 'user', content: '質問 A' }];
  let hook;
  const options = {
    apiUrl: 'https://rag.invalid', chatApiUrl: 'https://chat.invalid', ragMode,
    messages, currentSession,
    setMessages: (update) => { messages = typeof update === 'function' ? update(messages) : update; },
    setCurrentSession() {}, setError: (message) => calls.errors.push(message), setLoading() {},
    getAuthToken: async () => 'synthetic-token',
    handleAuthenticationError: (err) => { calls.authChecks.push(err); return err?.status === 401; },
    fetchSessions: async (mode, shouldApply) => {
      calls.sessions += 1;
      calls.sessionModes.push(mode);
      calls.sessionGuards.push(shouldApply);
      const response = await axios.default.get('https://chat.invalid/chat/sessions', { params: { mode } });
      if (shouldApply && !shouldApply()) return 'skipped';
      calls.appliedSessions += 1;
      const ids = (response.data?.sessions ?? []).map((session) => session.sessionId).filter((id) => typeof id === 'string');
      calls.appliedSessionIds.push(ids);
      return ids;
    },
    fetchSessionMessages: (sessionId, mode, stillWanted) => {
      hook.detachStream(); // 画面の fetchSessionMessages と同じく、最初の await より前に呼ぶ
      calls.reloads.push(sessionId);
      calls.reloadModes.push(mode);
      calls.reloadArgs.push(stillWanted);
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
  // options は、画面の描画し直しの代わりに書き換えられるよう返す（hook は、いちばん新しい options を読む）
  // rerender: options を書き換えた後に、描画し直しの代わりに effect を流し直す
  const rerender = () => { for (const effect of effects) effect(); };
  const unmount = () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); };
  return { hook, calls, options, rerender, unmount, fireSlowTimers, recovering: slots[1], notices: () => Array.from(messages, (m) => m.stream?.notice).filter(Boolean), messages: () => messages };
}

/** 時計を止めて、進めたい分だけ進める（新しい会話の印の期限は Date.now で決まる）。 */
function fakeClock(t) {
  const real = Date.now;
  let at = real();
  Date.now = () => at;
  t.after(() => { Date.now = real; });
  return { now: () => at, advance: (ms) => { at += ms; } };
}

/** sessionStorage の代わり（globalThis.window に置く）。 */
function fakeSessionStorage(t) {
  const stored = new Map();
  const priorWindow = globalThis.window;
  globalThis.window = { sessionStorage: {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)); },
    removeItem: (key) => { stored.delete(key); },
  } };
  t.after(() => { globalThis.window = priorWindow; });
  return stored;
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
  assert.ok(calls.get.every((url) => url.endsWith('/chat/sessions'))); // 一覧は更新しても、回答履歴は読み直さない
  assert.equal(calls.get.length, 1);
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

test('法令モード: 途切れた・受付未確認の読み直しは、送ったときのモード（law）で履歴を読み、質問を送り直さない', async () => {
  for (const outcome of ['interrupted', 'unconfirmed']) {
    const id = globalThis.crypto.randomUUID();
    let streamCalls = 0;
    let searchingLabel;
    const loaded = loadHook({
      ragMode: 'law',
      get: async () => answerFor(id),
      readRagStream: async ({ onEvent }) => {
        streamCalls += 1;
        // 受付未確認は、応答が返る前に通信が失敗した場合。イベントは 1 つも届かない
        if (outcome === 'unconfirmed') return { outcome };
        onEvent({ event: 'stage', data: { key: 'search', state: 'start' } });
        await settle(3); // 描画の 1 コマを待つ
        searchingLabel = loaded.messages().at(-1).stream?.label;
        return { outcome };
      },
    });
    const { hook, calls } = loaded;
    assert.equal(await hook.runStream({ clientRequestId: id, mode: 'law' }, 'synthetic-token', 'u1'), 'handled', outcome);
    // 進み具合の 1 行は法令の文言（設計 10.4 L5）。検索を始めた所まで届いた時だけ見る。
    // この試験台は 5 秒のタイマーをすぐに進めるので、検索が長い時の待ちの案内（法令にも足す）が付く
    if (outcome === 'interrupted') assert.equal(searchingLabel, '法令を探しています。検索に時間がかかっています。このタブを開いたままなら、ほかのタブで作業していても検索は続きます');
    // 履歴の GET も、画面に出すための読み込み直しも mode=law（通常モードの履歴を読まない）
    assert.ok(calls.configs.length >= 1, outcome);
    assert.deepEqual(calls.configs.map((config) => config.params.mode), calls.configs.map(() => 'law'), outcome);
    assert.deepEqual(calls.reloads, ['session-A'], outcome);
    assert.deepEqual(calls.reloadModes, ['law'], outcome);
    assert.equal(streamCalls, 1, outcome); // 同じ質問を送り直していない
  }
});

test('法令モード: 新しい会話で受付まで届いて途切れたら、会話の一覧を law で読み込み直し、その会話の履歴を law で読む', async () => {
  const id = globalThis.crypto.randomUUID();
  const { hook, calls } = loadHook({
    ragMode: 'law', currentSession: null,
    get: async () => answerFor(id),
    readRagStream: async ({ onEvent }) => {
      onEvent({ event: 'stage', data: { key: 'accepted', sessionId: 'session-new' } });
      return { outcome: 'interrupted' };
    },
  });
  assert.equal(await hook.runStream({ clientRequestId: id, mode: 'law' }, 'synthetic-token', 'u1'), 'handled');
  assert.ok(calls.sessionModes.length >= 1);
  assert.deepEqual(calls.sessionModes, calls.sessionModes.map(() => 'law'));
  assert.ok(calls.get.filter((url) => url.includes('/messages')).every((url) => url.includes('/chat/sessions/session-new/messages')));
  assert.deepEqual(calls.configs.map((config) => config.params.mode), calls.configs.map(() => 'law'));
  assert.deepEqual(calls.reloads, ['session-new']); // 画面に出すための読み込み直しも、受付で分かった会話
  assert.deepEqual(calls.reloadModes, ['law']);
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

test('④ 新しい会話の 504 は、後から一覧に出た会話を拾い、期限（送信から 120 秒）まで一覧を確かめ直す（送信は止めない）', async (t) => {
  const clock = fakeClock(t);
  let listReads = 0;
  const { hook, calls, notices, recovering } = loadHook({
    currentSession: null,
    get: async (url) => {
      assert.match(url, /\/chat\/sessions$/u);
      listReads += 1;
      clock.advance(5000);
      return { data: { sessions: listReads < 4 ? [{ sessionId: 'old' }] : [{ sessionId: 'old' }, { sessionId: 'new-session' }] } };
    },
  });
  hook.recoverTimedOut(504, hook.issueRequestId());
  // 新しい会話は ID が画面に無いので、案内は最初から「一覧で確かめる」
  assert.deepEqual(notices(), ['回答が画面に届きませんでした。少し待ってから、左の会話一覧に今回の会話があるか確認してください']);
  await settle();
  assert.equal(listReads, 24); // 送信から 120 秒まで、5 秒おき（新しい会話が出ても終えない）
  assert.equal(calls.sessions, 2); // すぐの 1 回と、新しい会話が出た時の 1 回
  assert.deepEqual(calls.appliedSessionIds.at(-1), ['old', 'new-session']); // 回数ではなく、今回の会話 A が実際に画面へ反映されたことを確認する
  assert.equal(recovering.history.includes(true), false);
});

test('新しい会話のストリーミングで、質問が届いたか分からない時（受付未確認）も、送信から 120 秒まで一覧を確かめ直す', async (t) => {
  const clock = fakeClock(t);
  let listReads = 0;
  const { hook, calls } = loadHook({
    currentSession: null,
    // 送信から 80 秒後（16 回目の確認）に、サーバーが保存した会話が一覧に出る
    get: async () => { listReads += 1; clock.advance(5000); return { data: { sessions: listReads < 16 ? [] : [{ sessionId: 'saved-at-80s' }] } }; },
    readRagStream: async () => ({ outcome: 'unconfirmed' }),
  });
  await hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1');
  await settle();
  assert.equal(calls.sessions, 2); // すぐの 1 回と、80 秒後に出た時の 1 回
  assert.equal(listReads, 24);
});

test('期限の直前に始めた確認が、期限の後に新しい会話を返した時も、一覧に反映する（その後は、もう確かめない）', async (t) => {
  const clock = fakeClock(t);
  const sentAt = clock.now();
  const starts = [];
  const { hook, calls } = loadHook({
    currentSession: null,
    get: async () => {
      starts.push(clock.now() - sentAt);
      if (starts.length <= 2) { clock.advance(59_000); return { data: { sessions: [] } }; }
      clock.advance(3000); // 送信から 118 秒に始めた確認が、121 秒に返る
      return { data: { sessions: [{ sessionId: 'saved-at-117s' }] } };
    },
  });
  hook.issueRequestId();
  hook.detachStream();
  await settle();
  assert.deepEqual(starts, [0, 59_000, 118_000, 121_000]); // 121 秒に返った ID 確認の一覧反映は行う。次のID確認は始めない
  assert.equal(calls.sessions, 2); // すぐの 1 回と、期限をまたいで返った会話の分
});

test('④ 画面に結び付いた一覧の確かめ直し（同期の 504・ストリーミングの受付未確認）は、別の会話へ移ったら止まる', async () => {
  for (const path of ['sync', 'stream']) {
    let listReads = 0;
    const { hook, calls } = loadHook({
      currentSession: null,
      get: async () => { listReads += 1; return { data: { sessions: [{ sessionId: 'old' }] } }; },
      readRagStream: async () => ({ outcome: 'unconfirmed' }),
    });
    // 送信の入口（issueRequestId）を通さずに作った ID を使う。「新しい会話で送った」印が無いので、移った後の見張りは始まらない
    if (path === 'sync') hook.recoverTimedOut(504, globalThis.crypto.randomUUID());
    else await hook.runStream({ clientRequestId: globalThis.crypto.randomUUID() }, 'synthetic-token', 'u1');
    await settle(20);
    if (path === 'stream') {
      assert.ok(listReads >= 2, path);
      assert.equal(calls.sessions, 1, path);
    }
    hook.detachStream();
    const stoppedAt = listReads;
    await settle();
    assert.ok(listReads <= stoppedAt + 1, path); // 移った時に読んでいた 1 回を除き、それ以上読まない
    assert.equal(calls.sessions, 1, path);
  }
});

// --- 新しい会話の見張り（全部のチャットに共通。lib/new-conversation-watch.mjs） ---
// どのモードの送信も issueRequestId を通り、会話を離れる時は detachStream を通る。hook は、その 2 か所だけを見る。

test('新しい会話で質問を送ったまま別の会話へ移ると、移った後に保存された会話を一覧に出す。送信から 120 秒で止まり、確かめ直しは 1 本だけ', async (t) => {
  const clock = fakeClock(t);
  let sessions = [{ sessionId: 'old' }];
  // 一覧の確認 1 回につき、5 秒進める（5 秒おきの確かめ直し）
  const { hook, calls } = loadHook({ currentSession: null, get: async () => { clock.advance(5000); return { data: { sessions } }; } });
  hook.issueRequestId(); // 新しい会話で送った（同期・ストリーミング・じっくり調べるのどれも、送る前にここを通る）
  clock.advance(20_000);
  hook.detachStream(); // 送ってから 20 秒後、回答が届く前に、別の会話を開いた・「新しいチャット」を押した
  await settle(5);
  assert.equal(calls.sessions, 1); // すぐの 1 回（この時点では、まだ保存されていない）
  hook.detachStream(); // 確かめ直しの途中で、もう一度別の会話へ移った（2 本目は走らせない）
  sessions = [{ sessionId: 'old' }, { sessionId: 'saved-later' }]; // サーバーが走り切って保存した
  await settle();
  assert.equal(calls.sessions, 2); // 新しい会話が出たので、画面の一覧を新しくした
  assert.deepEqual(calls.sessionModes, ['normal', 'normal']);
  // 離れた時点で残り 100 秒。確認のたびに 5 秒進むので、20 回目で期限（送信から 120 秒）に着いて終わる
  assert.equal(calls.get.length, 20);
  assert.ok(calls.get.every((url) => url === 'https://chat.invalid/chat/sessions'));
  hook.detachStream(); // 期限の後は、別の会話へ移っても確かめ直さない
  await settle(20);
  assert.equal(calls.get.length, 20);
  assert.equal(calls.sessions, 2);
});

test('確かめ直しは、確認に時間がかかっても、送信から 120 秒を過ぎたら次の確認を始めない', async (t) => {
  const clock = fakeClock(t);
  const starts = [];
  let sentAt = 0;
  const { hook } = loadHook({
    currentSession: null,
    onSleep: (ms) => clock.advance(ms), // 5 秒おきの待ち
    get: async () => { starts.push(clock.now() - sentAt); clock.advance(8000); return { data: { sessions: [] } }; }, // 確認 1 回に 8 秒かかる
  });
  sentAt = clock.now();
  hook.issueRequestId();
  hook.detachStream();
  await settle();
  assert.ok(starts.length >= 5, String(starts.length));
  assert.ok(Math.max(...starts) < 120_000, `最後の確認の開始は送信から ${Math.max(...starts)} ミリ秒`);
  const reads = starts.length;
  await settle(50);
  assert.equal(starts.length, reads);
});

test('会話が画面で確定していれば、会話を離れても一覧を確かめ直さない（続きの質問・最初の回答が届いた後）', async () => {
  // 続きの質問（会話の ID がある）
  const existing = loadHook({ currentSession: 'session-A', get: async () => ({ data: { sessions: [] } }) });
  existing.hook.issueRequestId();
  existing.hook.detachStream();
  await settle(20);
  assert.deepEqual(existing.calls.get, []);
  assert.equal(existing.calls.sessions, 0);

  // 新しい会話で送り、回答が届いて会話が確定した後に、別の会話へ移った
  const answered = loadHook({ currentSession: null, get: async () => ({ data: { sessions: [] } }) });
  answered.hook.issueRequestId();
  answered.options.currentSession = 'session-new'; // 画面が setCurrentSession した後の描画
  answered.hook.detachStream();
  await settle(20);
  assert.deepEqual(answered.calls.get, []);
  assert.equal(answered.calls.sessions, 0);
  // 印は消えているので、その後に新しいチャットへ移ってから離れても、確かめ直さない
  answered.options.currentSession = null;
  answered.hook.detachStream();
  await settle(20);
  assert.deepEqual(answered.calls.get, []);
});

test('確かめ直しは、送った時のモードの一覧を読む。画面が別のモードの一覧を出している間は、画面の一覧を入れ替えない', async (t) => {
  const clock = fakeClock(t);
  let sessions = [{ sessionId: 'old' }];
  const { hook, calls, options } = loadHook({ currentSession: null, ragMode: 'law', get: async () => { clock.advance(5000); return { data: { sessions } }; } });
  hook.issueRequestId(); // 法令の新しい会話で送った
  options.ragMode = 'normal'; // 通常モードへ切り替えた
  hook.detachStream();
  await settle(5);
  sessions = [{ sessionId: 'old' }, { sessionId: 'law-saved-later' }];
  await settle();
  assert.ok(calls.get.length >= 2);
  assert.ok(calls.configs.every((config) => config.params.mode === 'law')); // 読むのは法令の一覧
  assert.equal(calls.sessions, 0); // 通常モードの一覧を、法令の一覧で入れ替えない
});

test('チャットの画面を開き直した時（ほかの画面から戻った・読み込み直した）も、新しい会話が一覧に出るまで確かめ直す', async (t) => {
  const clock = fakeClock(t);
  const stored = fakeSessionStorage(t);
  const KEY = 'eleknowledge.pendingNewConversation.chat';

  const before = loadHook({ currentSession: null, get: async () => ({ data: { sessions: [] } }) });
  before.hook.issueRequestId(); // 新しい会話で送り、回答が届く前にチャットの画面を離れた（hook は捨てられる）
  // 印の中身は、対象（モード）と時刻だけ。質問の文・会話の ID・利用者の情報は置かない
  assert.deepEqual([...stored.keys()], [KEY]);
  assert.deepEqual(JSON.parse(stored.get(KEY)).map((mark) => Object.keys(mark).sort()), [['scope', 'sentAt', 'until']]);
  assert.equal(JSON.parse(stored.get(KEY))[0].scope, 'normal');

  let sessions = [{ sessionId: 'old' }];
  const after = loadHook({ currentSession: null, get: async () => { clock.advance(5000); return { data: { sessions } }; } });
  after.hook.resumeNewConversationWatch(); // 画面を開いた時に呼ぶ
  await settle(5);
  sessions = [{ sessionId: 'old' }, { sessionId: 'saved-later' }];
  await settle();
  assert.equal(after.calls.sessions, 2); // すぐの 1 回と、新しい会話が出た時の 1 回
  assert.equal(stored.size, 0); // 期限を過ぎたら、印は消える

  // 印が無ければ、開いた時に何もしない
  const plain = loadHook({ currentSession: null, get: async () => ({ data: { sessions: [] } }) });
  plain.hook.resumeNewConversationWatch();
  await settle(20);
  assert.deepEqual(plain.calls.get, []);

  // 同期の送信・じっくり調べる: 画面の側で会話が確定したら（回答が届いた・受け付けられた）、印を消す。
  // その後にチャットの画面を離れて戻っても、確かめ直さない
  const answered = loadHook({ currentSession: null, get: async () => ({ data: { sessions: [] } }) });
  answered.hook.issueRequestId();
  assert.equal(stored.size, 1);
  answered.options.currentSession = 'session-new'; // 画面が setCurrentSession した後の描画
  answered.rerender();
  assert.equal(stored.size, 0);
  const back = loadHook({ currentSession: null, get: async () => ({ data: { sessions: [] } }) });
  back.hook.resumeNewConversationWatch();
  await settle(20);
  assert.deepEqual(back.calls.get, []);
});

test('確かめ直しの途中でページを読み込み直しても、続きから確かめ直す（印は、期限まで残す）', async (t) => {
  const clock = fakeClock(t);
  const stored = fakeSessionStorage(t);
  let sessions = [{ sessionId: 'old' }];
  const before = loadHook({ currentSession: null, get: async () => ({ data: { sessions } }) });
  before.hook.issueRequestId();
  clock.advance(10_000);
  before.hook.detachStream(); // 「新しいチャット」を押した（確かめ直しが始まる）
  await settle(5);
  assert.equal(stored.size, 1); // 確かめ直しを始めても、印は残る

  // まだ保存されていない間に、F5 で読み込み直した（新しい hook。前の hook の確かめ直しは、画面と一緒に無くなる）
  clock.advance(10_000);
  const after = loadHook({ currentSession: null, get: async () => { clock.advance(5000); return { data: { sessions } }; } });
  after.hook.resumeNewConversationWatch();
  await settle(5);
  assert.equal(after.calls.sessions, 1);
  sessions = [{ sessionId: 'old' }, { sessionId: 'saved-after-reload' }]; // 読み込み直した後に保存された
  await settle();
  assert.equal(after.calls.sessions, 2);
  // 読み込み直した時点で残り 100 秒（送信から 20 秒）。期限は、読み込み直しでは延びない
  assert.equal(after.calls.get.length, 20);
});

test('手放した会話の確かめ直しの途中で、次の新しい会話の回答が届いても、手放した会話の確かめ直しは続ける', async (t) => {
  const clock = fakeClock(t);
  const stored = fakeSessionStorage(t);
  let sessions = [{ sessionId: 'old' }];
  const { hook, calls, options, rerender } = loadHook({ currentSession: null, get: async () => { clock.advance(5000); return { data: { sessions } }; } });
  hook.issueRequestId(); // 会話 A（新しい会話）
  hook.detachStream(); // A を手放して「新しいチャット」
  await settle(3);
  hook.issueRequestId(); // 会話 B（新しい会話）
  options.currentSession = 'session-B'; // B の回答が届いて、会話が確定した
  rerender();
  assert.equal(stored.size, 1); // A の印は残る（B の分だけ消える）
  sessions = [{ sessionId: 'old' }, { sessionId: 'session-B' }, { sessionId: 'session-A-saved-later' }];
  await settle();
  assert.ok(calls.sessions >= 2); // A が出た時に、画面の一覧を新しくした
  assert.equal(stored.size, 0);
});

test('同じ画面で次の新しい会話が先に完了しても、先の未確認送信が後から一覧に出るまで確かめる', async (t) => {
  const clock = fakeClock(t);
  let sessions = [{ sessionId: 'old' }];
  const { hook, calls } = loadHook({
    currentSession: null,
    get: async () => { clock.advance(5000); return { data: { sessions } }; },
    readRagStream: async ({ onEvent }) => {
      onEvent({ event: 'done', data: { sessionId: 'session-B' } });
      return { outcome: 'done' };
    },
  });
  hook.issueRequestId(); // 先の質問は結果未確認のまま
  const secondRequest = hook.issueRequestId(); // 同じ画面で、次の質問を送る
  await hook.runStream({ clientRequestId: secondRequest }, 'synthetic-token', 'u2'); // 次の会話が先に完了
  sessions = [{ sessionId: 'old' }, { sessionId: 'session-B' }];
  await settle(5);
  sessions = [...sessions, { sessionId: 'session-A-saved-later' }]; // 先の会話が後から保存
  await settle();
  assert.ok(calls.sessions >= 3, JSON.stringify(calls)); // 次の完了時・見張り開始時・先の会話が一覧に出た時
});

test('見張りの一覧取得中に画面を閉じるかモードを変えたら、遅い応答を反映しない', async () => {
  for (const leave of ['unmount', 'mode']) {
    let resolveRefresh;
    const refreshResponse = new Promise((resolve) => { resolveRefresh = resolve; });
    const loaded = loadHook({ currentSession: null, get: () => refreshResponse });
    loaded.hook.issueRequestId();
    loaded.hook.issueRequestId();
    assert.equal(loaded.calls.sessions, 1);
    assert.equal(typeof loaded.calls.sessionGuards[0], 'function');
    if (leave === 'unmount') loaded.unmount();
    else { loaded.options.ragMode = 'law'; loaded.rerender(); }
    resolveRefresh({ data: { sessions: [{ sessionId: 'saved-later' }] } });
    await settle(20);
    assert.equal(loaded.calls.appliedSessions, 0, leave);
    if (leave === 'mode') loaded.unmount();
  }
});

test('アンマウント後に会話 ID の確認が返っても、一覧の更新を始めない', async () => {
  let resolveIds;
  const idsResponse = new Promise((resolve) => { resolveIds = resolve; });
  let getCount = 0;
  const loaded = loadHook({
    currentSession: null,
    get: () => (++getCount === 1 ? Promise.resolve({ data: { sessions: [] } }) : idsResponse),
  });
  loaded.hook.issueRequestId();
  loaded.hook.issueRequestId();
  await settle(10);
  assert.equal(loaded.calls.sessions, 1);
  assert.equal(getCount, 2);
  loaded.unmount();
  resolveIds({ data: { sessions: [{ sessionId: 'saved-later' }] } });
  await settle(20);
  assert.equal(loaded.calls.sessions, 1);
  assert.equal(getCount, 2);
});

test('アンマウント後に認証トークンが届いても、会話 ID の取得を始めない', async () => {
  let resolveToken;
  let tokenCalls = 0;
  const token = new Promise((resolve) => { resolveToken = resolve; });
  const loaded = loadHook({ currentSession: null });
  loaded.options.getAuthToken = () => { tokenCalls += 1; return token; };
  loaded.hook.issueRequestId();
  loaded.hook.issueRequestId();
  await settle(10);
  assert.equal(tokenCalls, 1);
  assert.equal(loaded.calls.get.length, 1); // 最初の一覧更新だけ
  loaded.unmount();
  resolveToken('synthetic-token');
  await settle(20);
  assert.equal(loaded.calls.get.length, 1);
});

test('別モードへ移った後の見張りの 401 はログイン処理を起こさない', async () => {
  for (const changeMode of [true, false]) {
    let rejectIds;
    const idsResponse = new Promise((_, reject) => { rejectIds = reject; });
    let getCount = 0;
    const loaded = loadHook({
      currentSession: null,
      get: () => (++getCount === 1 ? Promise.resolve({ data: { sessions: [] } }) : idsResponse),
    });
    loaded.hook.issueRequestId();
    loaded.hook.issueRequestId();
    await settle(10);
    assert.equal(getCount, 2);
    if (changeMode) { loaded.options.ragMode = 'law'; loaded.rerender(); }
    rejectIds(Object.assign(new Error('expired'), { status: 401 }));
    await settle(5);
    assert.equal(loaded.calls.authChecks.length, changeMode ? 0 : 1);
    loaded.unmount();
  }
});

test('別モードへ移った後にトークン取得が401なら、見張りを終了し印は残す', async (t) => {
  const stored = fakeSessionStorage(t);
  const loaded = loadHook({ currentSession: null });
  const before = Date.now();
  let tokenCalls = 0;
  loaded.options.getAuthToken = async () => {
    tokenCalls += 1;
    loaded.options.ragMode = 'law';
    loaded.rerender();
    throw Object.assign(new Error('expired'), { status: 401 });
  };

  loaded.hook.issueRequestId();
  loaded.hook.issueRequestId();
  await settle(50);

  assert.equal(tokenCalls, 1); // 401 の後に、期限まで次の一覧取得を繰り返さない
  assert.equal(loaded.calls.authChecks.length, 0); // 見えないモードの401でログインへ移さない
  assert.deepEqual(loaded.calls.errors, []); // 切替先へエラーを出さない
  assert.equal(stored.size, 1); // A が見つかるか期限が来るまで送信印を保つ
  // 残っているのが B の送信の印だけでなく、手放した A の期限（until = A の送信から 120 秒後）であることも見る
  const normalMark = JSON.parse([...stored.values()][0]).find((mark) => mark.scope === 'normal');
  assert.ok(normalMark.until >= before + 120000 && normalMark.until <= Date.now() + 120000, JSON.stringify(normalMark));
  loaded.unmount();
});

test('新しい会話のストリーミングを止めた時も、会話が保存されるまで一覧を確かめ直す（受付が届く前に止めた時も）。受け付けられなかった時（4xx）は確かめ直さない', async (t) => {
  const clock = fakeClock(t);
  for (const accepted of [true, false]) {
    let sessions = [{ sessionId: 'old' }];
    const stopped = loadHook({
      currentSession: null,
      get: async () => { clock.advance(5000); return { data: { sessions } }; },
      readRagStream: async ({ onEvent }) => {
        if (accepted) onEvent({ event: 'stage', data: { key: 'accepted', sessionId: 'session-new' } });
        return { outcome: 'aborted' }; // 「止める」。質問が届いていれば、サーバーは走り切って、後から保存する
      },
    });
    await stopped.hook.runStream({ clientRequestId: stopped.hook.issueRequestId() }, 'synthetic-token', 'u1');
    await settle(5);
    assert.equal(stopped.calls.sessions, 1, String(accepted));
    sessions = [{ sessionId: 'old' }, { sessionId: 'session-new' }];
    await settle();
    assert.equal(stopped.calls.sessions, 2, String(accepted));
  }

  const rejected = loadHook({
    currentSession: null,
    get: async () => ({ data: { sessions: [] } }),
    readRagStream: async () => ({ outcome: 'http_error', status: 400, body: { error: 'ValidationError' } }),
  });
  assert.equal(await rejected.hook.runStream({ clientRequestId: rejected.hook.issueRequestId() }, 'synthetic-token', 'u1'), 'rejected');
  rejected.hook.detachStream();
  await settle(20);
  assert.deepEqual(rejected.calls.get, []);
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
  const boundedListReads = calls.configs.filter((config) => config.timeout !== undefined);
  assert.ok(boundedListReads.length > 0);
  assert.ok(boundedListReads.every((config) => config.timeout === 10000));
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

test('続き 3: 新しい会話の 504 の後、別のタブの会話 B が先に一覧に出ても確かめ続け、今回の会話 A が出た時にも一覧を新しくする', async (t) => {
  let listReads = 0;
  const lists = [['old'], ['old', 'B'], ['old', 'B'], ['old', 'B', 'A']];
  const clock = fakeClock(t);
  const { hook, calls } = loadHook({
    currentSession: null,
    get: async () => {
      const ids = lists[Math.min(listReads, lists.length - 1)];
      listReads += 1;
      clock.advance(5000);
      return { data: { sessions: ids.map((sessionId) => ({ sessionId })) } };
    },
  });
  hook.recoverTimedOut(504, hook.issueRequestId());
  await settle();
  assert.equal(calls.sessions, 3); // すぐの 1 回・B が出た時・A が出た時
  assert.equal(listReads, 24);
  const boundedListReads = calls.configs.filter((config) => config.timeout !== undefined);
  assert.ok(boundedListReads.length > 0);
  assert.ok(boundedListReads.every((config) => config.timeout === 10000));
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
  // 「この読み込み直しはまだ有効か」を返す関数を渡す（渡されたら、画面は一時的な失敗でエラーを出さない）
  assert.deepEqual(calls.reloadArgs.map((arg) => typeof arg), ['function', 'function']);
  assert.deepEqual(calls.errors, []);
});

// --- 画面側の計測（POST /chat/client-timing） ---

const sseEvents = (events) => async ({ onEvent }) => {
  for (const [event, data] of events) {
    await tick(); // 描画の 1 コマを挟む（requestAnimationFrame は setImmediate に差し替えてある）
    await tick();
    onEvent({ event, data });
  }
  await tick();
  await tick();
  return { outcome: 'done' };
};
const ANSWER_EVENTS = [
  ['stage', { key: 'accepted', sessionId: 'session-A' }],
  ['delta', { text: '機種が未指定です。', kind: 'notice' }],
  ['delta', { text: '溝の幅は' }],
  ['delta', { text: '10 mm です' }],
  ['done', { sessionId: 'session-A', content: '機種が未指定です。溝の幅は 10 mm です', responseType: 'pages', aiMessageId: 'a1' }],
];
const TIMING_KEYS = ['clientRequestId', 'transport', 'outcome', 'responseType', 'hadNotice', 'httpStartMs', 'acceptedMs', 'firstAnswerTextMs', 'doneMs'];

test('計測: フラグがオフ（未設定・on 以外）なら /chat/client-timing を呼ばない', async () => {
  for (const clientTiming of [undefined, '', 'true', 'ON', 'admin']) {
    const { hook, calls } = loadHook({ clientTiming, readRagStream: sseEvents(ANSWER_EVENTS) });
    assert.equal(await hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1'), 'handled');
    await settle(10);
    assert.deepEqual(calls.timing, [], String(clientTiming));
  }
});

test('計測: フラグが on で done なら 1 回だけ送る（URL・メソッド・Authorization・本文）。① ≦ ② ≦ ③ の順', async () => {
  const { hook, calls } = loadHook({ clientTiming: 'on', readRagStream: sseEvents(ANSWER_EVENTS) });
  const id = hook.issueRequestId();
  assert.equal(await hook.runStream({ clientRequestId: id, query: '質問 A', userId: 'synthetic-user' }, 'synthetic-token', 'u1'), 'handled');
  await settle(10);
  assert.equal(calls.timing.length, 1);
  const [{ url, init, body }] = calls.timing;
  assert.equal(url, 'https://chat.invalid/chat/client-timing');
  assert.equal(init.method, 'POST');
  assert.equal(init.keepalive, true);
  assert.equal(init.headers.Authorization, 'Bearer synthetic-token');
  assert.deepEqual(Object.keys(body).sort(), [...TIMING_KEYS].sort());
  assert.equal(body.clientRequestId, id);
  assert.equal(body.transport, 'stream');
  assert.equal(body.outcome, 'done');
  assert.equal(body.responseType, 'pages');
  assert.equal(body.hadNotice, true);
  for (const key of ['httpStartMs', 'acceptedMs', 'firstAnswerTextMs', 'doneMs']) assert.ok(Number.isInteger(body[key]), key);
  assert.ok(body.httpStartMs <= body.acceptedMs);
  assert.ok(body.acceptedMs <= body.firstAnswerTextMs);
  assert.ok(body.firstAnswerTextMs <= body.doneMs);
  // 質問文・回答・sessionId・userId は送らない
  assert.doesNotMatch(init.body, /質問 A|溝の幅|session-A|synthetic-user/u);
});

test('計測: fallback・stopped・interrupted・unconfirmed・error のそれぞれで outcome が合い、1 回だけ送る', async () => {
  const cases = [
    ['fallback', async () => ({ outcome: 'http_error', status: 403, body: { message: 'Missing Authentication Token' } }), 'fallback'],
    ['stopped', async ({ onEvent }) => { onEvent({ event: 'stage', data: { key: 'accepted' } }); return { outcome: 'aborted' }; }, 'handled'],
    ['interrupted', async ({ onEvent }) => { onEvent({ event: 'stage', data: { key: 'accepted' } }); return { outcome: 'interrupted' }; }, 'handled'],
    ['unconfirmed', async () => ({ outcome: 'unconfirmed', errorName: 'TypeError' }), 'handled'],
    ['error', async () => ({ outcome: 'http_error', status: 500, body: { message: 'failed' } }), 'handled'],
    ['error', async ({ onEvent }) => { onEvent({ event: 'error', data: { message: 'failed' } }); return { outcome: 'error' }; }, 'handled'],
  ];
  for (const [expected, readRagStream, returned] of cases) {
    let id;
    const { hook, calls } = loadHook({ clientTiming: 'on', readRagStream, get: async () => answerFor(id) });
    id = hook.issueRequestId();
    assert.equal(await hook.runStream({ clientRequestId: id }, 'synthetic-token', 'u1'), returned, expected);
    await settle();
    assert.equal(calls.timing.length, 1, expected);
    const { body } = calls.timing[0];
    assert.equal(body.outcome, expected);
    assert.equal(body.doneMs, null, expected);
    assert.equal(body.firstAnswerTextMs, null, expected);
    if (expected === 'fallback') {
      // 同期へ切り替える時は、どの時点も測っていない扱い
      for (const key of ['httpStartMs', 'acceptedMs']) assert.equal(body[key], null, key);
    } else {
      assert.ok(Number.isInteger(body.httpStartMs), expected);
    }
  }
});

test('計測: 認証切れ（401）では送らない（切れたトークンで送っても 401 になるだけ）', async () => {
  const { hook, calls } = loadHook({ clientTiming: 'on', readRagStream: async () => ({ outcome: 'http_error', status: 401, body: null }) });
  assert.equal(await hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1'), 'handled');
  await settle(10);
  assert.deepEqual(calls.timing, []);
});

test('計測: 送信が失敗（reject・500・例外）しても、回答の表示と戻り値は変わらない', async () => {
  const failures = [
    async () => { throw new TypeError('Failed to fetch'); },
    async () => ({ ok: false, status: 500 }),
    () => { throw new Error('sync failure'); },
  ];
  for (const timingFetch of failures) {
    const { hook, calls, messages } = loadHook({ clientTiming: 'on', timingFetch, readRagStream: sseEvents(ANSWER_EVENTS) });
    assert.equal(await hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1'), 'handled');
    await settle(10);
    assert.equal(calls.timing.length, 1);
    assert.deepEqual(calls.errors, []);
    const answer = Array.from(messages()).find((m) => m.id === 'a1');
    assert.equal(answer.content, '機種が未指定です。溝の幅は 10 mm です');
    assert.equal(answer.stream.phase, 'done');
  }
});

test('計測: 別の会話へ移って手放された実行は送らない', async () => {
  let current;
  const { hook, calls } = loadHook({
    clientTiming: 'on',
    readRagStream: async ({ onEvent }) => {
      onEvent({ event: 'stage', data: { key: 'accepted' } });
      current.detachStream(); // 会話 B を開いた
      return { outcome: 'aborted' };
    },
  });
  current = hook;
  assert.equal(await hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1'), 'handled');
  await settle(10);
  assert.deepEqual(calls.timing, []);
});

test('計測: 起点（issueRequestId で作った ID）が分からない送信は測らない', async () => {
  const { hook, calls } = loadHook({ clientTiming: 'on', readRagStream: sseEvents(ANSWER_EVENTS) });
  await hook.runStream({ clientRequestId: globalThis.crypto.randomUUID() }, 'synthetic-token', 'u1');
  await settle(10);
  assert.deepEqual(calls.timing, []);
});

test('続き 5: 読み込み直しの GET を保留したまま読み直しが終わったら、その後に GET が返っても「有効か」は false', async () => {
  let id;
  const { hook, calls, recovering, notices, fireSlowTimers } = loadHook({
    get: async () => answerFor(id),
    reloadResults: [() => new Promise(() => {})], // 画面に出すための GET が返らない
  });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(20);
  assert.equal(calls.reloads.length, 1);
  const [first] = calls.reloadArgs;
  assert.equal(first(), true); // 読み直しが続いていて、この回が最新
  fireSlowTimers(); // 1 回目が時間切れ
  await settle(20);
  assert.equal(calls.reloads.length, 2);
  assert.equal(first(), false); // 次の回の読み込み直しが始まった後に返った古い GET は反映しない
  assert.equal(calls.reloadArgs[1](), true);
  for (let i = 0; i < 100 && recovering.value; i += 1) {
    fireSlowTimers();
    await settle(5);
  }
  assert.equal(recovering.value, false); // 読み直しが終わり、送信欄が戻った
  assert.deepEqual(notices(), [TIMED_OUT_GAVE_UP]);
  // 利用者が次の質問を送った後に古い GET が返っても、どの回の読み込み直しも有効でない
  assert.ok(calls.reloadArgs.every((stillWanted) => stillWanted() === false));
});

test('続き 6: 読み込み直しが時間切れになったら、次の回が始まる前でも、その回の GET は有効でない', async () => {
  let id;
  const { hook, calls, recovering, fireSlowTimers } = loadHook({
    get: async () => answerFor(id),
    reloadResults: [() => new Promise(() => {})], // 画面に出すための GET が返らない
  });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(20);
  const [first] = calls.reloadArgs;
  assert.equal(first(), true);
  fireSlowTimers(); // 1 回目が時間切れ
  for (let i = 0; i < 20; i += 1) await null; // マイクロタスクだけ進める（次の回までの待ち時間は終わっていない）
  assert.equal(calls.reloads.length, 1); // 次の回の読み込み直しは始まっていない
  assert.equal(recovering.value, true); // 読み直しは続いている
  assert.equal(first(), false); // この間に 1 回目の GET が返っても、画面には反映しない
});

test('続き 5: 読み直しを手放したら（別の会話へ移った）、保留中の読み込み直しは有効でない', async () => {
  let id;
  const { hook, calls } = loadHook({ get: async () => answerFor(id), reloadResults: [() => new Promise(() => {})] });
  id = hook.issueRequestId();
  hook.recoverTimedOut(504, id);
  await settle(20);
  assert.equal(calls.reloadArgs[0](), true);
  hook.detachStream();
  assert.equal(calls.reloadArgs[0](), false);
});

test('計測: doneMs は応答の接続が終わった時点ではなく、done を描いた時点になる', async () => {
  let clock = 0;
  const realNow = performance.now.bind(performance);
  let endStream;
  const streamEnded = new Promise((resolve) => { endStream = resolve; });
  // 時刻を手で進める（ID を作った時刻・各描画の時刻）
  performance.now = () => clock;
  try {
    const { hook, calls } = loadHook({
      clientTiming: 'on',
      readRagStream: async ({ onEvent }) => {
        clock = 100;
        onEvent({ event: 'stage', data: { key: 'accepted' } });
        await settle(3); // 受付を描く
        clock = 400;
        onEvent({ event: 'delta', data: { text: '溝の幅は' } });
        await settle(3);
        clock = 1000;
        onEvent({ event: 'done', data: { content: '溝の幅は 10 mm', responseType: 'pages', aiMessageId: 'a1' } });
        await settle(3); // done を反映した描画（1 秒）
        clock = 10000;
        await streamEnded; // 応答の終端だけ 10 秒まで遅れる
        return { outcome: 'done' };
      },
    });
    const running = hook.runStream({ clientRequestId: hook.issueRequestId() }, 'synthetic-token', 'u1');
    await settle(20);
    endStream();
    assert.equal(await running, 'handled');
    await settle(5);
    assert.equal(calls.timing.length, 1);
    const { body } = calls.timing[0];
    assert.equal(body.acceptedMs, 100);
    assert.equal(body.firstAnswerTextMs, 400);
    assert.equal(body.doneMs, 1000);
  } finally {
    performance.now = realNow;
  }
});
