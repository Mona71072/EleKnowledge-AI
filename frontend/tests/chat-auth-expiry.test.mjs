import test from 'node:test';
import { effectiveChatFilters, initialResearchJob } from '../src/lib/chat-send-helpers.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import axios from 'axios';
import { createJobPoller } from '../src/lib/research-polling.mjs';
import { availableResearchSources, normalizeResearchSources } from '../src/lib/research-sources.mjs';
import { completedAnswerTexts, historyToMessages } from '../src/lib/chat-history.mjs';
import { hasSavedAnswerFor } from '../src/lib/rag-stream.mjs';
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
import { CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, chatSendErrorMessage, isChatQueryTooLong } from '../src/lib/chat-send-error.mjs';
import { CHAT_PAGE_MESSAGES, chatLoadErrorMessage } from '../src/lib/chat-page-messages.mjs';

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
    errorState: '',
    setError: (value) => {
      context.errorState = typeof value === 'function' ? value(context.errorState) : value;
      events.errors.push(context.errorState);
    },
    setLoading() {}, setIsLoadingSessions() {}, setResearchJob() {}, setResearchRateLimited() {},
    setMessages() {}, setInput() {}, textareaRef: { current: null },
    ragMode: 'normal', answerMode: 'research', researchModeAvailable: true,
    RESEARCH_MODE_SETTING: 'beta', loading: false, researchIsRunning: false,
    userId: 'synthetic-user', readOnlySession: false, input: 'synthetic question',
    currentSession: null, isLawMode: false, selectedCategories: [], selectedModel: '',
    researchSources: ['document'], researchQuota: null, availableResearchSources, normalizeResearchSources, historyToMessages, completedAnswerTexts,
    sortMessagesByTime, buildLoginPath, LOGIN_REASON_EXPIRED, hasSavedAnswerFor,
    CHAT_API_URL: 'https://chat.invalid', RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
    fetchAuthSession: async () => ({ tokens: { idToken: { toString: () => 'synthetic-token' } } }),
    // ストリーミング（useRagStream）は既定オフ。この検査は同期の経路を見る
    streamingAllowedFor: () => false, runStream: async () => 'fallback', detachStream() {},
    // じっくり調べるは管理者だけ。既定は管理者として検査する
    isResearchAllowedNow: async () => true,
    // 29 秒の上限で切れた時の読み直し（useRagStream）。既定は「504 ではない」
    recoverTimedOut: () => false,
    // 読み直し中（useRagStream の recovering）は送らせない。既定は読み直していない
    recovering: false,
    // fetchSessionMessages の呼び出しの通し番号（最後に呼ばれたものだけを画面に出す）
    sessionLoadRef: { current: 0 },
    sessionListLoadRef: { current: 0 }, sessionListModeRef: { current: 'normal' },
  };
  // 送信ごとの ID は useRagStream の issueRequestId が作る（送信の時点の画面と対で覚える。#255 レビュー ①）
  context.issueRequestId = () => context.crypto.randomUUID();
  context.handleAuthenticationError = compile(findVariable('handleAuthenticationError'), context);
  context.getAuthToken = compile(findVariable('getAuthToken'), context);
  Object.assign(context, { CHAT_SEND_ERROR_MESSAGES, isChatQueryTooLong, setSessionsLoadFailed() {}, viewEpochRef: { current: 0 }, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {}, effectiveChatFilters, initialResearchJob });
  // 失敗の文は決まった日本語の文にする（#278）
  Object.assign(context, { RESEARCH_SEND_ERROR_MESSAGES, chatSendErrorMessage, CHAT_PAGE_MESSAGES, chatLoadErrorMessage });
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
      await compile(findVariable(name), context)(name === 'fetchSessions' ? undefined : 'synthetic-session');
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

test('29 秒の上限で切れた質問（504）は、エラーにせず読み直しに回す。じっくり調べるとほかの失敗は従来どおり', async () => {
  for (const [answerMode, status, recovers, expectError] of [
    ['normal', 504, true, false],
    ['normal', 500, false, true],
    ['research', 504, true, true],
  ]) {
    const { context, events } = setup();
    context.answerMode = answerMode;
    let ids = 0;
    context.crypto = { randomUUID: () => `synthetic-request-${(ids += 1)}` };
    const seen = [];
    const asked = [];
    const sent = [];
    context.recoverTimedOut = (value, requestId) => { seen.push(value); asked.push(requestId); return recovers && value === 504; };
    const failure = Object.assign(new axios.AxiosError('failed'), { response: { status, data: { message: 'Endpoint request timed out' } } });
    context.axios = { isAxiosError: axios.isAxiosError, post: async (_url, body) => { events.requests += 1; sent.push(body); throw failure; }, get: async () => ({ data: {} }) };
    await compile(findVariable('handleSendMessage'), context)();
    // 同じ質問を送り直さない
    assert.equal(events.requests, 1);
    // 読み直しに回した時は文を出さない。ほかの失敗は決まった日本語の文を出す（本文の英語は出さない）
    // 送信の始めに文を消す呼び出し（空文字）は数えない
    assert.deepEqual(events.errors.filter(Boolean), expectError ? [chatSendErrorMessage(failure, { query: context.input })] : [], `${answerMode} ${status}`);
    assert.equal(events.errors.some((message) => /timed out|エラーが発生しました/u.test(message)), false);
    // じっくり調べるの受付は 202 を返す別の API なので、読み直しに回さない
    assert.deepEqual(seen, answerMode === 'research' ? [] : [status]);
    // 読み直しは、送った要求の clientRequestId で照合する（質問の文面は渡さない）
    if (answerMode === 'normal') {
      assert.match(sent[0].clientRequestId, /^synthetic-request-\d+$/u);
      assert.deepEqual(asked, [sent[0].clientRequestId]);
    }
    assert.deepEqual(events.redirects, []);
  }
});

test('通常の質問は送信ごとに新しい clientRequestId を作り、ストリーミングと同期の要求の両方に入れる', async () => {
  const { context } = setup();
  context.answerMode = 'normal';
  let ids = 0;
  context.crypto = { randomUUID: () => `synthetic-request-${(ids += 1)}` };
  const streamed = [];
  const posted = [];
  context.streamingAllowedFor = () => true;
  context.runStream = async (payload) => { streamed.push(payload); return 'fallback'; };
  context.axios = { isAxiosError: axios.isAxiosError, post: async (_url, body) => { posted.push(body); return { data: { content: '回答', aiMessageId: 'a1' } }; }, get: async () => ({ data: {} }) };
  context.setStreamingMessageId = () => {};
  context.setStreamingMessages = () => {};
  context.modelFromQuestionToSelect = () => null;
  const send = compile(findVariable('handleSendMessage'), context);
  await send();
  await send();
  assert.equal(streamed.length, 2);
  assert.equal(posted.length, 2);
  // 経路が無い時の同期でのやり直しは、同じ送信なので同じ ID
  assert.equal(streamed[0].clientRequestId, posted[0].clientRequestId);
  assert.equal(streamed[1].clientRequestId, posted[1].clientRequestId);
  // 送信ごとに別の ID
  assert.notEqual(posted[0].clientRequestId, posted[1].clientRequestId);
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
test('② 保存された回答を読み直している間（recovering）は、同じ会話で次の質問を送らない', async () => {
  for (const answerMode of ['normal', 'research']) {
    const { context, events } = setup();
    context.answerMode = answerMode;
    context.recovering = true;
    const added = [];
    context.setMessages = (update) => added.push(update);
    context.axios = {
      isAxiosError: axios.isAxiosError,
      post: async () => { events.requests += 1; return { data: {} }; },
      get: async () => { events.requests += 1; return { data: {} }; },
    };
    await compile(findVariable('handleSendMessage'), context)();
    assert.equal(events.requests, 0, answerMode);
    assert.deepEqual(added, [], answerMode); // 質問も画面に足さない（入力欄の文字は残る）
  }
});

test('② 送信欄は、読み直している間も送信中と同じく止まる（ChatComposer に loading || recovering || openingSession を渡す）', () => {
  assert.match(source, /<ChatComposer[\s\S]*?loading=\{loading \|\| recovering \|\| openingSession\}/u);
});

test('③ fetchSessionMessages は、画面へ反映できたら ok、取得に失敗したら failed、認証切れなら auth を返す。detachStream は最初の await より前に呼ぶ', async () => {
  for (const [status, expected] of [[200, 'ok'], [500, 'failed'], [401, 'auth']]) {
    const { context, events } = setup();
    let detached = 0;
    context.detachStream = () => { detached += 1; };
    let shown = null;
    context.setMessages = (value) => { shown = value; };
    context.setStreamingMessages = () => {};
    context.setStreamingMessageId = () => {};
    context.setCurrentSession = () => {};
    context.setReadOnlySession = () => {};
    context.resumeResearchJob = async () => {};
    context.axios = {
      isAxiosError: axios.isAxiosError,
      get: async () => {
        if (status !== 200) throw Object.assign(new axios.AxiosError('failed'), { response: { status } });
        return { data: { messages: [{ messageId: 'a1', role: 'assistant', content: '回答', timestamp: '2026-11-26T00:00:00Z' }] } };
      },
    };
    const pending = compile(findVariable('fetchSessionMessages'), context)('synthetic-session', 'normal');
    // 読み直し（useRagStream）は、この同期の呼び出しを自分の読み込み直しとして見分ける
    assert.equal(detached, 1, String(status));
    assert.equal(await pending, expected, String(status));
    if (expected === 'ok') assert.equal(shown[0].id, 'a1');
    else assert.equal(shown, null);
    assert.equal(events.errors.length > 0, expected !== 'ok', String(status));
  }
});

test('復旧時の表示用 GET は、期待する clientRequestId の回答行が無ければ画面を置き換えず failed を返す', async () => {
  const { context, events } = sessionLoadContext();
  const requestId = '66666666-6666-4666-8666-666666666666';
  const savedAnswer = { messageId: 'saved-answer', role: 'assistant', content: '保存された回答', clientRequestId: requestId, timestamp: '2026-11-26T00:00:00Z' };
  assert.equal(
    hasSavedAnswerFor([savedAnswer], requestId),
    historyToMessages([savedAnswer], 'A').some((message) => message.role === 'assistant' && message.clientRequestId === requestId),
  ); // 履歴正規化は assistant role / clientRequestId を保つ
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: async () => ({ data: { messages: [
      { messageId: 'old-answer', role: 'assistant', content: '古い回答', clientRequestId: '77777777-7777-4777-8777-777777777777', timestamp: '2026-11-26T00:00:00Z' },
    ] } }),
  };
  const fetchSessionMessages = compile(findVariable('fetchSessionMessages'), context);
  assert.equal(await fetchSessionMessages('A', 'normal', () => true, requestId), 'failed');
  assert.deepEqual(context.shown, []);
  assert.equal(context.current, undefined);
  assert.deepEqual(events.errors, []);

  context.axios.get = async () => ({ data: { messages: [
    savedAnswer,
  ] } });
  assert.equal(await fetchSessionMessages('A', 'normal', () => true, requestId), 'ok');
  assert.deepEqual(context.shown, [['saved-answer']]);
  assert.equal(context.current, 'A');
});

/** useRagStream({ … }) に渡す設定のうち、`name` の値（式の文字列）を返す。 */
function useRagStreamOption(name) {
  let found;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useRagStream' && ts.isObjectLiteralExpression(node.arguments[0])) {
      const property = node.arguments[0].properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === name);
      if (property) found = property.initializer.getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `useRagStream に ${name} を渡していること`);
  return found;
}

test('番人: useRagStream へ渡す fetchSessionMessages の中継は、4 つ目の引数（期待する clientRequestId）をそのまま渡す', () => {
  // #315 との衝突を解く時に手で直す所。中継で 4 つ目を落とすと、読み直しの照合が黙って飛ばされる（#325）
  const calls = [];
  const relay = compile(useRagStreamOption('fetchSessionMessages'), { fetchSessionMessages: (...args) => calls.push(args) });
  const stillWanted = () => true;
  relay('session-A', 'normal', stillWanted, 'expected-request-id');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['session-A', 'normal', stillWanted, 'expected-request-id']);
});

function sessionLoadContext() {
  const { context, events } = setup();
  context.detachStream = () => {};
  context.shown = [];
  context.setMessages = (value) => context.shown.push(Array.from(value, (m) => m.id));
  context.setStreamingMessages = () => {};
  context.setStreamingMessageId = () => {};
  context.setCurrentSession = (id) => { context.current = id; };
  context.setReadOnlySession = () => {};
  context.resumeResearchJob = async () => {};
  return { context, events };
}

test('続き 1: 会話 A の読み込み直しを待つ間に会話 B を開き、B が先に返っても、後から返った A で画面を B から A に戻さない', async () => {
  const { context, events } = sessionLoadContext();
  const pending = {};
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: (url) => new Promise((resolve) => {
      const sessionId = url.split('/').at(-2);
      pending[sessionId] = () => resolve({ data: { messages: [{ messageId: `${sessionId}-answer`, role: 'assistant', content: '回答', timestamp: '2026-11-26T00:00:00Z' }] } });
    }),
  };
  const fetchSessionMessages = compile(findVariable('fetchSessionMessages'), context);
  const loadA = fetchSessionMessages('A', 'normal', () => true); // 読み直しが回答を見つけて A を読み込み直す
  const loadB = fetchSessionMessages('B', 'normal'); // その間に利用者が B を開く
  await new Promise((resolve) => setImmediate(resolve));
  pending.B();
  assert.equal(await loadB, 'ok');
  pending.A();
  assert.equal(await loadA, 'failed'); // 追い越された。読み直しは「反映できなかった」と読み、次の回で left になる
  assert.deepEqual(context.shown, [['B-answer']]);
  assert.equal(context.current, 'B');
  assert.deepEqual(events.errors, []);
});

test('続き 1: 追い越された読み込みが失敗しても、エラーを出さない（画面は後から開いた会話のもの）', async () => {
  const { context, events } = sessionLoadContext();
  const pending = {};
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: (url) => new Promise((resolve, reject) => {
      const sessionId = url.split('/').at(-2);
      pending[sessionId] = sessionId === 'A'
        ? () => reject(Object.assign(new axios.AxiosError('failed'), { response: { status: 500 } }))
        : () => resolve({ data: { messages: [] } });
    }),
  };
  const fetchSessionMessages = compile(findVariable('fetchSessionMessages'), context);
  const loadA = fetchSessionMessages('A', 'normal');
  const loadB = fetchSessionMessages('B', 'normal');
  await new Promise((resolve) => setImmediate(resolve));
  pending.B();
  pending.A();
  assert.equal(await loadB, 'ok');
  assert.equal(await loadA, 'failed');
  assert.deepEqual(events.errors, []);
});

test('続き 4: 読み直しからの読み込み直しの一時的な失敗（500）ではエラーを出さず、利用者が自分で開いた時の失敗は今までどおり出す', async () => {
  for (const fromRecovery of [true, false]) {
    const { context, events } = sessionLoadContext();
    context.axios = {
      isAxiosError: axios.isAxiosError,
      get: async () => { throw Object.assign(new axios.AxiosError('failed'), { response: { status: 500 } }); },
    };
    const stillWanted = fromRecovery ? () => true : undefined; // 利用者が自分で開いた時は渡さない
    const result = await compile(findVariable('fetchSessionMessages'), context)('synthetic-session', 'normal', stillWanted);
    assert.equal(result, 'failed');
    assert.deepEqual(events.errors, fromRecovery ? [] : [CHAT_PAGE_MESSAGES.openFailed]);
  }
});

test('続き 4: 読み直しからの読み込み直しでも、認証切れ（401）は auth を返してログインへ進める', async () => {
  const { context, events } = sessionLoadContext();
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: async () => { throw Object.assign(new axios.AxiosError('Unauthorized'), { response: { status: 401 } }); },
  };
  const result = await compile(findVariable('fetchSessionMessages'), context)('synthetic-session', 'normal', () => true);
  assert.equal(result, 'auth');
  assert.deepEqual(events.redirects, [EXPIRED_LOGIN_PATH]);
});

test('続き 5: 有効でなくなった読み込み直し（時間切れ・読み直しが終わった後に返った GET）は、setMessages を呼ばずに failed を返す', async () => {
  for (const status of [200, 500, 401]) {
    const { context, events } = sessionLoadContext();
    let wanted = true;
    let respond;
    context.axios = {
      isAxiosError: axios.isAxiosError,
      get: () => new Promise((resolve, reject) => {
        respond = () => (status === 200
          ? resolve({ data: { messages: [{ messageId: 'old-answer', role: 'assistant', content: '回答', timestamp: '2026-11-26T00:00:00Z' }] } })
          : reject(Object.assign(new axios.AxiosError('failed'), { response: { status } })));
      }),
    };
    const load = compile(findVariable('fetchSessionMessages'), context)('A', 'normal', () => wanted);
    await new Promise((resolve) => setImmediate(resolve));
    wanted = false; // 読み直しが時間切れで終わり、利用者が次の質問 B を送った
    respond();
    assert.equal(await load, 'failed', String(status));
    assert.deepEqual(context.shown, [], String(status)); // 画面の B を消さない
    assert.equal(context.current, undefined, String(status));
    assert.deepEqual(events.errors, [], String(status));
    // 打ち切った回の 401 ではログインへ進めない（認証切れは、次の回の履歴の確認が見つけて進める）
    assert.deepEqual(events.redirects, [], String(status));
  }
});

test('続き 5: 利用者が自分で開いた時（stillWanted なし）は今までどおり反映する', async () => {
  const { context } = sessionLoadContext();
  context.axios = {
    isAxiosError: axios.isAxiosError,
    get: async () => ({ data: { messages: [{ messageId: 'a1', role: 'assistant', content: '回答', timestamp: '2026-11-26T00:00:00Z' }] } }),
  };
  assert.equal(await compile(findVariable('fetchSessionMessages'), context)('A', 'normal'), 'ok');
  assert.deepEqual(context.shown, [['a1']]);
});
