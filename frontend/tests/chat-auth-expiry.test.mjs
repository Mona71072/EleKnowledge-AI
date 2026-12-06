import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import axios from 'axios';
import { createJobPoller } from '../src/lib/research-polling.mjs';
import { availableResearchSources, normalizeResearchSources } from '../src/lib/research-sources.mjs';
import { sortMessagesByTime } from '../src/lib/chat-message-order.mjs';
import { buildLoginPath, LOGIN_REASON_EXPIRED } from '../src/lib/login-redirect.mjs';

const EXPIRED_LOGIN_PATH = '/login?next=%2Fchat&reason=expired';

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

// 送信の前の字数の判定と、会話の一覧の失敗の印（この検査の 401 の経路では使わない）
import { CHAT_SEND_ERROR_MESSAGES, isChatQueryTooLong } from '../src/lib/chat-send-error.mjs';

function setup() {
  const events = { redirects: [], errors: [], stopped: 0, requests: 0 };
  const context = {
    Error, axios, crypto: { randomUUID: () => 'synthetic-request' },
    console: { error() {} },
    router: { replace: (path) => events.redirects.push(path) },
    loginRedirectedRef: { current: false },
    researchPollerRef: { current: { stopAll: () => { events.stopped += 1; } } },
    pendingResearchRequestRef: { current: null },
    searchWait: { text: '', recordAnswer() {} },
    setError: (error) => events.errors.push(error),
    setLoading() {}, setIsLoadingSessions() {}, setResearchJob() {}, setResearchRateLimited() {},
    setMessages() {}, setInput() {}, textareaRef: { current: null },
    ragMode: 'normal', answerMode: 'research', researchModeAvailable: true,
    RESEARCH_MODE_SETTING: 'beta', loading: false, researchIsRunning: false,
    userId: 'synthetic-user', readOnlySession: false, input: 'synthetic question',
    currentSession: null, isLawMode: false, selectedCategories: [], selectedModel: '',
    researchSources: ['document'], researchQuota: null, availableResearchSources, normalizeResearchSources, sortMessagesByTime, buildLoginPath, LOGIN_REASON_EXPIRED,
    CHAT_API_URL: 'https://chat.invalid', RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
    fetchAuthSession: async () => ({ tokens: { idToken: { toString: () => 'synthetic-token' } } }),
    // ストリーミング（useRagStream）は既定オフ。この検査は同期の経路を見る
    streamingAllowed: false, runStream: async () => 'fallback', detachStream() {},
    // じっくり調べるは管理者だけ。既定は管理者として検査する
    isResearchAllowedNow: async () => true,
  };
  context.handleAuthenticationError = compile(findVariable('handleAuthenticationError'), context);
  context.getAuthToken = compile(findVariable('getAuthToken'), context);
  Object.assign(context, { CHAT_SEND_ERROR_MESSAGES, isChatQueryTooLong, setSessionsLoadFailed() {}, viewEpochRef: { current: 0 } });
  return { context, events };
}

test('401 stops polling and redirects once; other failures do not redirect', () => {
  const { context, events } = setup();
  for (const status of [403, 429, 500, undefined]) {
    assert.equal(context.handleAuthenticationError({ isAxiosError: true, response: { status } }), false);
  }
  assert.equal(events.redirects.length, 0);
  const error = Object.assign(new Error('Authentication required'), { status: 401 });
  assert.equal(context.handleAuthenticationError(error), true);
  assert.equal(context.handleAuthenticationError({ isAxiosError: true, response: { status: 401 } }), true);
  assert.deepEqual(events.redirects, [EXPIRED_LOGIN_PATH]);
  assert.match(events.errors[0], /もう一度ログイン/u);
  assert.equal(events.stopped, 2);
});

test('missing or expired tokens are 401, while network errors keep their identity', async () => {
  const { context } = setup();
  assert.equal(await context.getAuthToken(), 'synthetic-token');
  for (const session of [{}, { tokens: {} }]) {
    context.fetchAuthSession = async () => session;
    await assert.rejects(context.getAuthToken(), (error) => error.status === 401);
  }
  for (const name of ['NotAuthorizedException', 'UserUnAuthenticatedException']) {
    context.fetchAuthSession = async () => { throw Object.assign(new Error('expired'), { name }); };
    await assert.rejects(context.getAuthToken(), (error) => error.status === 401);
  }
  const networkError = new Error('Network Error');
  context.fetchAuthSession = async () => { throw networkError; };
  await assert.rejects(context.getAuthToken(), (error) => error === networkError);
});

for (const name of ['handleSendMessage', 'fetchSessions', 'fetchSessionMessages', 'resumeResearchJob', 'refreshQuota']) {
  test(`${name}: API 401 or missing tokens redirect without retrying the request`, async () => {
    for (const answerMode of name === 'handleSendMessage' ? ['normal', 'research'] : ['research']) {
    for (const missingToken of [false, true]) {
      const { context, events } = setup();
      context.answerMode = answerMode;
      const unauthorized = Object.assign(new axios.AxiosError('Unauthorized'), { response: { status: 401 } });
      context.axios = {
        isAxiosError: axios.isAxiosError,
        get: async () => { events.requests += 1; throw unauthorized; },
        post: async () => { events.requests += 1; throw unauthorized; },
      };
      if (missingToken) context.fetchAuthSession = async () => ({});
      await compile(findVariable(name), context)('synthetic-session');
      assert.deepEqual(events.redirects, [EXPIRED_LOGIN_PATH]);
      assert.equal(events.requests, missingToken ? 0 : 1);
    }
    }
  });
}

test('管理者でない利用者の画面は、じっくり調べるの API を呼ばず、選択肢も出さない', async () => {
  const { context, events } = setup();
  context.isResearchAllowedNow = async () => false;
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: async () => { events.requests += 1; return { data: { job: null } }; },
  };
  await compile(findVariable('resumeResearchJob'), context)('synthetic-session');
  assert.equal(events.requests, 0);
  assert.deepEqual(events.redirects, []);
  // 選択肢・残り回数の取得・送信の分岐は、すべて researchModeAvailable（管理者の判定つき）で決まる
  assert.equal(findVariable('researchModeAvailable'), 'useResearchAllowed() && !isLawMode');
  assert.ok(source.includes('if (userId && researchModeAvailable) void refreshQuota();'));
  // URL の ?research=1 も、管理者と確かめてから「じっくり調べる」を選ぶ
  assert.ok(source.includes("void isResearchAllowedNow().then((allowed) => { if (allowed) setAnswerMode('research'); });"));
});

test('progress 401 stops the real poller without rescheduling or reporting give-up', async () => {
  const { context, events } = setup();
  let pollerOptions;
  context.createJobPoller = (options) => { pollerOptions = options; return { stopAll() {} }; };
  context.document = { addEventListener() {}, removeEventListener() {} };
  const effects = [];
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect') effects.push(node.arguments[0].getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  compile(effects.find((effect) => effect.includes('createJobPoller')), context)();
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: async () => { throw Object.assign(new axios.AxiosError('Unauthorized'), { response: { status: 401 } }); },
  };
  const timers = new Map();
  let timerId = 0;
  const poller = createJobPoller({
    ...pollerOptions,
    setTimer: (fn) => { timers.set(++timerId, fn); return timerId; },
    clearTimer: (id) => timers.delete(id),
    onGiveUp: () => assert.fail('401 must not become a polling timeout'),
  });
  context.researchPollerRef.current = poller;
  poller.start('synthetic-job');
  const [tickId, tick] = [...timers.entries()][1];
  timers.delete(tickId);
  await tick();
  assert.equal(timers.size, 0);
  assert.deepEqual(events.redirects, [EXPIRED_LOGIN_PATH]);
});