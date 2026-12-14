import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { CHAT_PAGE_MESSAGES, chatLoadErrorMessage } from '../src/lib/chat-page-messages.mjs';

const source = readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8');
const ast = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function findVariable(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must exist in the chat page`);
  return found;
}
function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}
function deferred() {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup({ mode = 'normal', requests = [] } = {}) {
  const events = { sessions: [], loading: [], failed: [], errors: [], auth: 0, requests: [] };
  const started = requests.map(() => deferred());
  const context = {
    axios: { get: (url, config) => {
      const index = events.requests.length;
      events.requests.push({ url, config });
      started[index]?.resolve();
      return requests[index]?.promise ?? Promise.resolve({ data: { sessions: [] } });
    } },
    CHAT_API_URL: 'https://chat.invalid', ragMode: mode, getAuthToken: async () => 'synthetic-token',
    handleAuthenticationError: (err) => { if (err?.response?.status === 401) { events.auth += 1; return true; } return false; },
    setSessions: (value) => events.sessions.push(value),
    setIsLoadingSessions: (value) => events.loading.push(value),
    setSessionsLoadFailed: (value) => events.failed.push(value),
    errorState: '',
    setError: (value) => {
      context.errorState = typeof value === 'function' ? value(context.errorState) : value;
      if (context.errorState) events.errors.push(context.errorState);
    },
    sessionListLoadRef: { current: 0 }, sessionListModeRef: { current: mode },
    console: { error() {} }, CHAT_PAGE_MESSAGES, chatLoadErrorMessage,
  };
  return { context, events, started };
}

test('会話一覧の応答は新しい要求を追い越さず、成功時に実際に表示するIDを返す', async () => {
  const first = deferred(); const second = deferred();
  const { context, events, started } = setup({ requests: [first, second] });
  const fetchSessions = compile(findVariable('fetchSessions'), context);
  const old = fetchSessions('normal');
  await started[0].promise;
  context.sessionListModeRef.current = 'law';
  context.ragMode = 'law';
  const current = fetchSessions('law');
  await started[1].promise;
  second.resolve({ data: { sessions: [{ sessionId: 'law-A' }, { sessionId: 'law-B' }] } });
  assert.deepEqual(await current, ['law-A', 'law-B']);
  first.resolve({ data: { sessions: [{ sessionId: 'normal-old' }] } });
  assert.equal(await old, 'skipped');
  assert.deepEqual(events.sessions, [[{ sessionId: 'law-A' }, { sessionId: 'law-B' }]]);
  assert.deepEqual(events.failed, [false]);
  assert.deepEqual(events.loading, [true, true, false], 'an old finally must not end the current loading state');
});

test('失敗した古い一覧応答は、現在の成功表示・エラー・finally状態を上書きしない', async () => {
  const first = deferred(); const second = deferred();
  const { context, events, started } = setup({ requests: [first, second] });
  const fetchSessions = compile(findVariable('fetchSessions'), context);
  const old = fetchSessions('normal');
  await started[0].promise;
  context.sessionListModeRef.current = 'law'; context.ragMode = 'law';
  const current = fetchSessions('law');
  await started[1].promise;
  second.resolve({ data: { sessions: [] } });
  assert.deepEqual(await current, [], 'an empty but successful list is distinct from failure');
  first.reject(Object.assign(new Error('old failure'), { response: { status: 500 } }));
  assert.equal(await old, 'skipped');
  assert.deepEqual(events.sessions, [[]]);
  assert.deepEqual(events.failed, [false]);
  assert.deepEqual(events.errors, []);
  assert.deepEqual(events.loading, [true, true, false]);
});

test('同じモードの一覧取得でも、後から始まった応答だけを画面に出す', async () => {
  const first = deferred(); const second = deferred();
  const { context, events, started } = setup({ requests: [first, second] });
  const fetchSessions = compile(findVariable('fetchSessions'), context);
  const older = fetchSessions('normal');
  await started[0].promise;
  const newer = fetchSessions('normal');
  await started[1].promise;
  second.resolve({ data: { sessions: [{ sessionId: 'newest' }] } });
  assert.deepEqual(await newer, ['newest']);
  first.resolve({ data: { sessions: [{ sessionId: 'stale' }] } });
  assert.equal(await older, 'skipped');
  assert.deepEqual(events.sessions, [[{ sessionId: 'newest' }]]);
  assert.deepEqual(events.loading, [true, true, false]);
});

test('画面に結び付いた一覧取得は、認証待ちの間に画面を離れたらHTTP取得を始めない', async () => {
  const token = deferred();
  const { context, events } = setup();
  context.getAuthToken = () => token.promise;
  let shouldApply = true;
  const fetchSessions = compile(findVariable('fetchSessions'), context);
  const fetching = fetchSessions('normal', () => shouldApply);
  await Promise.resolve();
  shouldApply = false;
  token.resolve('synthetic-token');
  assert.equal(await fetching, 'skipped');
  assert.deepEqual(events.requests, []);
  assert.deepEqual(events.sessions, []);
  assert.deepEqual(events.loading, [true, false]);
});

test('画面に結び付いた一覧取得は、通信中に画面を離れたら応答を反映しない', async () => {
  const request = deferred();
  const { context, events, started } = setup({ requests: [request] });
  let shouldApply = true;
  const fetchSessions = compile(findVariable('fetchSessions'), context);
  const fetching = fetchSessions('normal', () => shouldApply);
  await started[0].promise;
  shouldApply = false;
  request.resolve({ data: { sessions: [{ sessionId: 'stale' }] } });
  assert.equal(await fetching, 'skipped');
  assert.deepEqual(events.sessions, []);
  assert.deepEqual(events.failed, []);
  assert.deepEqual(events.loading, [true, false]);
});

test('初回 ?mode=law は state のクロージャがnormalでも law 一覧を取得する', async () => {
  const request = deferred();
  const { context, events, started } = setup({ requests: [request] });
  context.sessionListModeRef.current = 'law';
  context.ragMode = 'normal'; // setRagMode(law) の直後、再描画前のクロージャ
  const fetching = compile(findVariable('fetchSessions'), context)('law');
  await started[0].promise;
  assert.equal(events.requests[0].config.params.mode, 'law');
  request.resolve({ data: { sessions: [] } });
  assert.deepEqual(await fetching, []);
});

test('現在の一覧取得は失敗・認証切れ・モード違いを呼び側へ返す', async () => {
  const failed = deferred();
  const failedSetup = setup({ requests: [failed] });
  const fetchFailed = compile(findVariable('fetchSessions'), failedSetup.context);
  const failedPromise = fetchFailed('normal');
  failed.reject(Object.assign(new Error('no network'), { response: { status: 500 } }));
  assert.equal(await failedPromise, 'failed');
  assert.deepEqual(failedSetup.events.failed, [true]);
  assert.equal(failedSetup.context.errorState, CHAT_PAGE_MESSAGES.listFailed);

  const unauthorized = deferred();
  const authSetup = setup({ requests: [unauthorized] });
  const fetchAuth = compile(findVariable('fetchSessions'), authSetup.context);
  const authPromise = fetchAuth('normal');
  unauthorized.reject(Object.assign(new Error('expired'), { response: { status: 401 } }));
  assert.equal(await authPromise, 'auth');
  assert.equal(authSetup.events.auth, 1);
  assert.deepEqual(authSetup.events.failed, []);

  const skippedSetup = setup();
  const fetchSkipped = compile(findVariable('fetchSessions'), skippedSetup.context);
  assert.equal(await fetchSkipped('law'), 'skipped');
  assert.deepEqual(skippedSetup.events.requests, []);
  assert.deepEqual(skippedSetup.events.loading, []);
});

test('一覧の再取得成功は一覧エラーだけを消し、送信など無関係なエラーを残す', async () => {
  const priorListFailure = setup({ requests: [Promise.resolve({ data: { sessions: [] } })] });
  priorListFailure.context.errorState = CHAT_PAGE_MESSAGES.listFailed;
  assert.deepEqual(await compile(findVariable('fetchSessions'), priorListFailure.context)('normal'), []);
  assert.equal(priorListFailure.context.errorState, '', 'the list failure notice is cleared after successful recovery');

  const unrelated = setup({ requests: [Promise.resolve({ data: { sessions: [] } })] });
  unrelated.context.errorState = '質問を送信できませんでした';
  await compile(findVariable('fetchSessions'), unrelated.context)('normal');
  assert.equal(unrelated.context.errorState, '質問を送信できませんでした');
});
