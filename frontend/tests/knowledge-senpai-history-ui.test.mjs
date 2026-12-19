import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as watchLib from '../src/lib/new-conversation-watch.mjs';

const conversationA = '11111111-1111-4111-8111-111111111111';
const conversationB = '22222222-2222-4222-8222-222222222222';
const empty = { turns: [], running: false };
const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(t, api, search = '') {
  const priorWindow = globalThis.window;
  const urls = [];
  globalThis.window = { location: { search }, history: { replaceState: (_state, _title, url) => urls.push(url) } };
  const values = [], effects = [];
  let cursor = 0;
  const react = {
    useState(initial) { const index = cursor++; if (!(index in values)) values[index] = initial; return [values[index], (value) => { values[index] = typeof value === 'function' ? value(values[index]) : value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in values)) values[index] = { current: initial }; return values[index]; },
    useEffect(effect, deps) {
      const index = cursor++, previous = effects[index];
      if (!previous || !deps || deps.some((value, n) => !Object.is(previous.deps?.[n], value))) effects[index] = { effect, deps, pending: true, cleanup: previous?.cleanup };
    },
  };
  const filename = new URL('../src/hooks/useSenpaiHistory.ts', import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), { fileName: filename.pathname, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const compiledModule = { exports: {} };
  new Function('require', 'module', 'exports', outputText)((name) => {
    if (name === 'react') return react;
    if (name === '@/lib/auth-helpers') return { getIdToken: async () => 'synthetic-token' };
    if (name === '@/lib/knowledge-senpai-history.mjs') return api;
    if (name === '@/lib/new-conversation-watch.mjs') return watchLib;
    throw new Error(`Unexpected dependency: ${name}`);
  }, compiledModule, compiledModule.exports);
  const restored = [];
  let cancelled = 0;
  const controllerRef = { current: { cancel: () => { cancelled += 1; }, restore: (saved) => restored.push(saved) } };
  const render = (snapshot = empty) => {
    cursor = 0;
    const result = compiledModule.exports.useSenpaiHistory(snapshot, controllerRef);
    for (const effect of effects) {
      if (!effect?.pending) continue;
      effect.pending = false;
      effect.cleanup?.();
      effect.cleanup = effect.effect();
    }
    return result;
  };
  t.after(() => { effects.forEach((effect) => effect?.cleanup?.()); globalThis.window = priorWindow; });
  return { render, restored, urls, controllerRef, cancelled: () => cancelled };
}

test('switching from one history to another ignores the older completion', async (t) => {
  const a = deferred(), b = deferred();
  const signals = [];
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: ({ conversationId, signal }) => { signals.push(signal); return conversationId === conversationA ? a.promise : b.promise; },
  });
  let ui = view.render();
  const first = ui.openConversation(conversationA);
  const second = ui.openConversation(conversationB);
  b.resolve({ conversationId: conversationB, turns: [], complete: true });
  await second;
  a.resolve({ conversationId: conversationA, turns: [], complete: true });
  await first;
  ui = view.render();
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(view.restored.map((saved) => saved.conversationId), [conversationB]);
  assert.equal(ui.opening, false);
  assert.equal(view.urls.at(-1), `/knowledge/chat?conversation=${conversationB}`);
});

test('new consultation cancels a pending history load without restoring it', async (t) => {
  const pending = deferred();
  let signal;
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: (request) => { signal = request.signal; return pending.promise; },
  });
  const ui = view.render();
  const reading = ui.openConversation(conversationA);
  ui.resetSelection();
  pending.resolve({ conversationId: conversationA, turns: [], complete: true });
  await reading;
  assert.equal(signal.aborted, true);
  assert.deepEqual(view.restored, []);
  assert.equal(view.urls.at(-1), '/knowledge/chat');
  assert.equal(view.render().opening, false);
});

test('history error is explicit, retry reloads the list, and backend completion remains visible', async (t) => {
  let calls = 0;
  const session = { conversationId: conversationA, title: '保存済みの質問', createdAt: '2026-10-20T00:00:00Z', lastMessageTime: '2026-10-20T00:00:00Z', messageCount: 1, daysUntilDeletion: 59 };
  const view = harness(t, {
    getSenpaiConversations: async () => { if (++calls === 1) throw Object.assign(new Error('履歴サービスに接続できません'), { code: 'server' }); return { sessions: [session], complete: false }; },
    readSenpaiConversation: async () => { throw new Error('unused'); },
  });
  view.render(); await flush();
  let ui = view.render();
  assert.match(ui.error, /接続できません/);
  assert.equal(ui.loading, false);
  ui.refresh(); view.render(); await flush();
  ui = view.render();
  assert.equal(ui.error, '');
  assert.equal(ui.entries[0].title, '保存済みの質問');
  assert.equal(ui.complete, false);
});

test('reload restores the consultation selected in the URL', async (t) => {
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: async ({ conversationId }) => ({ conversationId, turns: [], complete: false }),
  }, `?conversation=${conversationA}`);
  view.render(); await flush();
  assert.equal(view.restored[0].conversationId, conversationA);
  assert.equal(view.restored[0].complete, false);
});

test('new question appears before persistence and completion refreshes server history', async (t) => {
  let calls = 0;
  const view = harness(t, {
    getSenpaiConversations: async () => { calls += 1; return { sessions: [], complete: true }; },
    readSenpaiConversation: async () => { throw new Error('unused'); },
  });
  view.render(); await flush();
  const snapshot = { conversationId: conversationA, turns: [{ id: 1, query: '質問した内容', normal: { status: 'loading' }, law: { status: 'loading' } }], running: true };
  const ui = view.render(snapshot);
  assert.equal(ui.entries[0].title, '質問した内容');
  assert.equal(ui.entries[0].pending, true);
  view.render({ ...snapshot, running: false });
  view.render({ ...snapshot, running: false }); await flush();
  assert.equal(calls, 2);
});

test('the running consultation is kept until the saved one has been read, and kept when reading fails', async (t) => {
  const pending = deferred();
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: () => pending.promise,
  });
  const ui = view.render();
  const opening = ui.openConversation(conversationA);
  assert.equal(view.cancelled(), 0, 'nothing is cancelled while the history is still loading');
  pending.reject(Object.assign(new Error('読み込めません'), { code: 'server' }));
  await opening;
  assert.equal(view.cancelled(), 0, 'a failed read leaves the running consultation alone');
  assert.deepEqual(view.restored, []);
  assert.equal(view.render().openError, '読み込めません');
});

test('a successful read replaces the running consultation through restore, which stops it', async (t) => {
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  await view.render().openConversation(conversationB);
  assert.deepEqual(view.restored.map((saved) => saved.conversationId), [conversationB]);
});

// --- 手放した相談が一覧に出るまで確かめ直す（lib/new-conversation-watch.mjs。全部のチャットに共通の決まり） ---

/** 確かめ直しのタイマー（10 秒）だけを捕まえる。ほかのタイマーは本物のまま。 */
function captureWatchTimers(t) {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms !== watchLib.SENPAI_WATCH_INTERVAL_MS) return realSet(fn, ms, ...rest);
    timers.push(fn);
    return { watchTimer: timers.length - 1 };
  };
  globalThis.clearTimeout = (id) => {
    if (id && typeof id === 'object' && 'watchTimer' in id) timers[id.watchTimer] = null;
    else realClear(id);
  };
  t.after(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
  return { pending: () => timers.filter(Boolean), fire: () => { const fn = timers.findLast(Boolean); timers[timers.lastIndexOf(fn)] = null; fn(); } };
}

const savedEntry = (conversationId) => ({
  conversationId, title: '合成の質問', createdAt: '2026-12-10T00:00:00.000Z', lastMessageTime: '2026-12-10T00:00:00.000Z',
  messageCount: 1, daysUntilDeletion: 60,
});

test('実行中の相談を手放して別の相談を開くと、後から保存された相談が一覧に出る（読み込み中もエラーも出さずに確かめ直す）', async (t) => {
  const timers = captureWatchTimers(t);
  let sessions = [], calls = 0, fail = false;
  const view = harness(t, {
    getSenpaiConversations: async () => { calls += 1; if (fail) throw Object.assign(new Error('一時的な失敗'), { code: 'server' }); return { sessions, complete: true }; },
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  const running = { conversationId: conversationA, turns: [{ query: '合成の質問' }], running: true };
  const opened = { conversationId: conversationB, turns: [], running: false };
  view.render(running); await flush();
  assert.equal(calls, 1);
  view.render(opened); // 別の相談 B を開いた（restore が A を止めた）。サーバーは A を走り切って、後から保存する
  let ui = view.render(opened); await flush();
  assert.equal(calls, 2); // 今までどおりの、すぐの 1 回（まだ保存されていない）
  assert.equal(timers.pending().length, 1); // A が一覧に無いので、10 秒後にもう一度確かめる

  fail = true; // 確かめ直しの回が失敗しても、エラーを出さずに次の回で確かめる
  timers.fire(); ui = view.render(opened); await flush(); ui = view.render(opened);
  assert.equal(calls, 3);
  assert.equal(ui.error, '');
  assert.equal(ui.loading, false);
  assert.equal(timers.pending().length, 1);

  fail = false;
  sessions = [savedEntry(conversationA)]; // サーバーが保存した
  timers.fire(); ui = view.render(opened); await flush(); ui = view.render(opened);
  assert.equal(calls, 4);
  assert.deepEqual(ui.entries.map((entry) => entry.conversationId), [conversationA]);
  assert.equal(ui.loading, false);
  assert.equal(timers.pending().length, 0); // 見つかったので、確かめ直しを終える
});

test('同じ相談のまま終わった時（回答が届いた・取り消した）は、今までどおり 1 回だけ読む。期限を過ぎたら確かめ直しをやめる', async (t) => {
  const timers = captureWatchTimers(t);
  let calls = 0;
  const view = harness(t, {
    getSenpaiConversations: async () => { calls += 1; return { sessions: [], complete: true }; },
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  const running = { conversationId: conversationA, turns: [{ query: '合成の質問' }], running: true };
  view.render(running); await flush();
  view.render({ ...running, running: false });
  view.render({ ...running, running: false }); await flush();
  assert.equal(calls, 2);
  assert.equal(timers.pending().length, 0);

  // 手放した相談が、期限（360 秒）までに一覧に出なかった（受け付けられていなかった等）
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  view.render({ ...running, turns: [{ query: '合成の質問' }, { query: '続き' }] }); await flush();
  const opened = { conversationId: conversationB, turns: [], running: false };
  view.render(opened); view.render(opened); await flush();
  assert.equal(timers.pending().length, 1);
  const base = realNow();
  const before = calls;
  Date.now = () => base + watchLib.SENPAI_SAVE_WINDOW_MS + 1;
  timers.fire(); view.render(opened); await flush();
  assert.equal(timers.pending().length, 0);
  assert.equal(calls, before); // 待つ間に期限を過ぎたら、もう読まない
});

test('相談の実行中に画面を離れて戻った時も、その相談が一覧に出るまで確かめ直す', async (t) => {
  const timers = captureWatchTimers(t);
  const stored = new Map();
  const sessionStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)); },
    removeItem: (key) => { stored.delete(key); },
  };
  const before = harness(t, {
    getSenpaiConversations: async () => ({ sessions: [], complete: true }),
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  globalThis.window.sessionStorage = sessionStorage;
  before.render({ conversationId: conversationA, turns: [{ query: '合成の質問' }], running: true }); await flush();
  // 印の中身は、会話の ID と時刻だけ（質問の文は置かない）
  assert.deepEqual([...stored.keys()], [watchLib.SENPAI_PENDING_KEY]);
  const marks = JSON.parse(stored.get(watchLib.SENPAI_PENDING_KEY));
  assert.deepEqual(marks.map((mark) => Object.keys(mark).sort()), [['scope', 'sentAt', 'until']]);
  assert.equal(marks[0].scope, conversationA);

  // 画面を離れて戻った（新しい hook）。相談は選ばれていない
  let sessions = [];
  const after = harness(t, {
    getSenpaiConversations: async () => ({ sessions, complete: true }),
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  globalThis.window.sessionStorage = sessionStorage;
  let ui = after.render(); await flush();
  assert.equal(timers.pending().length, 1);
  sessions = [savedEntry(conversationA)];
  timers.fire(); ui = after.render(); await flush(); ui = after.render();
  assert.deepEqual(ui.entries.map((entry) => entry.conversationId), [conversationA]);
  assert.equal(timers.pending().length, 0);
  assert.equal(stored.size, 0); // 見つかったら印を消す
});

test('続けて相談を手放しても、先に手放した相談を取りこぼさない（後の相談が先に保存された時）', async (t) => {
  const timers = captureWatchTimers(t);
  let sessions = [];
  const view = harness(t, {
    getSenpaiConversations: async () => ({ sessions, complete: true }),
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  const runningA = { conversationId: conversationA, turns: [{ query: '合成の質問 A' }], running: true };
  const runningB = { conversationId: conversationB, turns: [{ query: '合成の質問 B' }], running: true };
  view.render(runningA); await flush();
  view.render(empty); view.render(empty); await flush(); // A を手放して「新しい相談」
  view.render(runningB); await flush();
  view.render(empty); view.render(empty); await flush(); // B も手放した
  assert.equal(timers.pending().length, 1);

  sessions = [savedEntry(conversationB)]; // 後の B が先に保存された
  timers.fire(); view.render(empty); await flush();
  let ui = view.render(empty);
  assert.deepEqual(ui.entries.map((entry) => entry.conversationId), [conversationB]);
  assert.equal(timers.pending().length, 1); // A がまだ無いので、確かめ直しを続ける

  sessions = [savedEntry(conversationA), savedEntry(conversationB)];
  timers.fire(); view.render(empty); await flush();
  ui = view.render(empty);
  assert.deepEqual(ui.entries.map((entry) => entry.conversationId), [conversationA, conversationB]);
  assert.equal(timers.pending().length, 0);
});

test('実行中のまま別の相談の実行に替わった時も、前の相談を確かめ直す', async (t) => {
  const timers = captureWatchTimers(t);
  let sessions = [], calls = 0;
  const view = harness(t, {
    getSenpaiConversations: async () => { calls += 1; return { sessions, complete: true }; },
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  view.render({ conversationId: conversationA, turns: [{ query: '合成の質問 A' }], running: true }); await flush();
  const runningB = { conversationId: conversationB, turns: [{ query: '合成の質問 B' }], running: true };
  let ui = view.render(runningB); ui = view.render(runningB); await flush(); ui = view.render(runningB);
  assert.equal(calls, 2);
  assert.equal(ui.loading, false); // 確かめ直しの回は「読み込み中」を出さない
  assert.equal(timers.pending().length, 1);
  sessions = [savedEntry(conversationA)];
  timers.fire(); view.render(runningB); await flush();
  ui = view.render(runningB);
  assert.ok(ui.entries.some((entry) => entry.conversationId === conversationA));
  assert.equal(timers.pending().length, 0); // B は実行中（画面にいる）ので、確かめ直さない
});

test('画面に戻った時の最初の一覧の読み込みが失敗しても、手放した相談を確かめ直す（失敗の表示は出し、読めたら消す）', async (t) => {
  const timers = captureWatchTimers(t);
  const stored = new Map([[watchLib.SENPAI_PENDING_KEY, JSON.stringify([{ scope: conversationA, sentAt: Date.now() - 30_000, until: null }])]]);
  let fail = true, sessions = [];
  const view = harness(t, {
    getSenpaiConversations: async () => { if (fail) throw Object.assign(new Error('相談履歴を取得できませんでした。'), { code: 'server' }); return { sessions, complete: true }; },
    readSenpaiConversation: async () => ({ conversationId: conversationB, turns: [], complete: true }),
  });
  globalThis.window.sessionStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)); },
    removeItem: (key) => { stored.delete(key); },
  };
  let ui = view.render(); await flush(); ui = view.render();
  assert.notEqual(ui.error, ''); // 利用者が開いた時の読み込みなので、失敗は出す
  assert.equal(timers.pending().length, 1); // それでも、次の回で確かめる

  fail = false;
  sessions = [savedEntry(conversationA)];
  timers.fire(); view.render(); await flush(); ui = view.render();
  assert.deepEqual(ui.entries.map((entry) => entry.conversationId), [conversationA]);
  assert.equal(ui.error, '');
  assert.equal(timers.pending().length, 0);
  assert.equal(stored.size, 0);
});
