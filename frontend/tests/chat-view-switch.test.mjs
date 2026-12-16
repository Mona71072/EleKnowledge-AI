import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import axios from 'axios';
import { modelFromQuestionToSelect } from '../src/lib/chat-model-from-question.mjs';
import { CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, chatSendErrorMessage, isChatQueryTooLong } from '../src/lib/chat-send-error.mjs';
import { CHAT_PAGE_MESSAGES, chatLoadErrorMessage } from '../src/lib/chat-page-messages.mjs';
import { availableResearchSources, normalizeResearchSources } from '../src/lib/research-sources.mjs';
import { completedAnswerTexts, historyToMessages } from '../src/lib/chat-history.mjs';
import { sortMessagesByTime } from '../src/lib/chat-message-order.mjs';
import { effectiveChatFilters, initialResearchJob } from '../src/lib/chat-send-helpers.mjs';
import { createNewConversationTracker, createViewTracker, refreshSessionsWhileWaiting } from '../src/lib/rag-stream.mjs';

// 回答を待つ間に会話を切り替えた時の画面の振る舞い（#CHAT-VIEW-SWITCH）。
// 画面のコード（app/chat/page.tsx）から関数を取り出し、画面の状態を記録する部屋で動かす（chat-send-error.test.mjs と同じやり方）。

const httpError = (status, data) => Object.assign(new axios.AxiosError('failed'), { response: { status, data } });
const KNOWN_MODEL = 'AXIEZ-LINKs';

function sourceOf(path) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  return ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function findVariable(ast, name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must exist`);
  return found;
}

function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}

const chatAst = sourceOf('../src/app/chat/page.tsx');
const handleSendMessage = findVariable(chatAst, 'handleSendMessage');
const fetchSessionMessages = findVariable(chatAst, 'fetchSessionMessages');
const handleNewSession = findVariable(chatAst, 'handleNewSession');

// 画面の状態。set* は関数の更新（prev => next）も受け付ける
function room({ post, get = async () => ({ data: { messages: [], readOnly: false } }), getToken = async () => 'synthetic-token' }) {
  const screen = {
    messages: [],
    loading: true, openingSession: false, error: '', input: '', currentSession: null, selectedModel: '', modelPickedFromQuestion: '',
    streamingMessageId: null, streamingMessages: {}, researchJob: null, researchQuota: null,
    pendingResearchRequest: { query: 'q' }, sessionsFetched: [], sessionMessagesFetched: [], recorded: [],
  };
  const setter = (key) => (value) => { screen[key] = typeof value === 'function' ? value(screen[key]) : value; };
  const viewEpochRef = { current: 0 };
  // 利用者が会話Bを開いた（読み直しの一覧の初期化まで含めて、画面と同じ順に起こす）
  const switchView = () => {
    viewEpochRef.current += 1;
    screen.messages = [{ id: 'user-B', role: 'user', content: '会話Bの質問', timestamp: '2026-12-07T00:00:01.000Z' }];
  };
  const context = {
    Error, console: { error() {} }, crypto: { randomUUID: () => 'synthetic-request' },
    document: { visibilityState: 'visible' }, textareaRef: { current: null },
    axios: {
      isAxiosError: axios.isAxiosError,
      post: (url, body) => post({ url, body, switchView, screen }),
      get: (url, options) => get({ url, options, screen }),
    },
    setMessages: setter('messages'), setLoading: setter('loading'), setError: setter('error'), setInput: setter('input'),
    setCurrentSession: setter('currentSession'), setSelectedModel: setter('selectedModel'),
    setModelPickedFromQuestion: setter('modelPickedFromQuestion'),
    setStreamingMessageId: setter('streamingMessageId'), setStreamingMessages: setter('streamingMessages'),
    setResearchJob: setter('researchJob'), setResearchRateLimited() {}, setResearchQuota: setter('researchQuota'),
    setReadOnlySession() {}, setIsLoadingSessions() {},
    viewEpochRef, sessionLoadRef: { current: 0 }, openSessionRef: { current: 0 },
    shownViewRef: { current: { session: null, idle: true } },
    openingSession: false, setOpeningSession: setter('openingSession'),
    fetchSessions: (mode) => { screen.sessionsFetched.push(mode); return Promise.resolve(); },
    fetchSessionMessages: (id, mode, stillWanted) => {
      screen.sessionMessagesFetched.push(id);
      if (stillWanted) screen.reloadStillWanted = stillWanted;
      return Promise.resolve('ok');
    },
    searchWait: { recordAnswer: (type) => screen.recorded.push(type) },
    pendingResearchRequestRef: { current: screen.pendingResearchRequest },
    researchPollerRef: { current: { start() {}, stopAll() {} } },
    resumeResearchJob: async () => {}, handleAuthenticationError: () => false,
    getAuthToken: getToken, detachStream() {},
    streamingAllowedFor: () => false, runStream: async () => 'fallback', recovering: false,
    recoverTimedOut: () => false, issueRequestId: () => 'synthetic-request-id',
    ragMode: 'normal', answerMode: 'normal', researchModeAvailable: true, researchIsRunning: false, loading: false,
    userId: 'synthetic-user', readOnlySession: false, isLoadingSessions: false, input: '会話Aの質問',
    currentSession: null, isLawMode: false, selectedCategories: [], selectedModel: '', modelPickedFromQuestion: '',
    researchSources: ['document'], researchQuota: null,
    availableResearchSources, normalizeResearchSources, modelFromQuestionToSelect, historyToMessages, completedAnswerTexts,
    sortMessagesByTime, effectiveChatFilters, initialResearchJob, isChatQueryTooLong, chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES,
    CHAT_PAGE_MESSAGES, chatLoadErrorMessage,
    CHAT_API_URL: 'https://chat.invalid', RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
    setSessionsLoadFailed() {},
  };
  context.handleSendMessageFn = compile(handleSendMessage, context);
  context.fetchSessionMessagesFn = compile(fetchSessionMessages, context);
  context.handleNewSessionFn = compile(handleNewSession, context);
  return { context, screen, viewEpochRef, switchView };
}

const syncAnswer = (overrides = {}) => ({
  data: {
    aiMessageId: 'ai-A', content: '会話Aの回答', timestamp: '2026-12-07T00:00:02.000Z',
    responseType: 'answer', sessionId: 'session-A', modelFromQuestion: KNOWN_MODEL, ...overrides,
  },
});

// --- 同期の回答（/rag/query）---

test('同期の回答が、会話を切り替えた後に届いたら、会話Bの画面に出さず、選択中の機種も会話Aの新規扱いも変えない', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => { switchView(); return syncAnswer(); },
  });
  await context.handleSendMessageFn();
  assert.deepEqual(screen.messages.map((m) => m.id), ['user-B'], 'A の回答を B の一覧に足さない');
  assert.equal(screen.selectedModel, '', '機種を A の質問から B に当てない');
  assert.equal(screen.currentSession, null, 'A の新規会話として B を上書きしない');
  assert.deepEqual(screen.sessionMessagesFetched, [], 'A の会話を開き直さない（利用者を A に戻さない）');
  assert.deepEqual(screen.sessionsFetched, ['normal'], '一覧は更新して A の会話を出す');
  assert.deepEqual(screen.recorded, ['answer'], '次の質問の待ちの案内は、回答の種類で決めつづける');
  assert.equal(screen.streamingMessageId, null, 'タイプライターを B に当てない');
  assert.equal(screen.error, '');
});

test('同期の回答が、会話を切り替えずに届いたら、これまでどおり画面に足し、新規会話なら会話Aを開く', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  await context.handleSendMessageFn();
  assert.equal(screen.messages.length, 2, '質問と回答の二つ');
  assert.equal(screen.messages[1].id, 'ai-A');
  assert.equal(screen.messages[1].content, '会話Aの回答');
  assert.equal(screen.selectedModel, KNOWN_MODEL, '未選択なら質問から読んだ機種を入れる');
  assert.equal(screen.modelPickedFromQuestion, KNOWN_MODEL);
  assert.equal(screen.currentSession, 'session-A');
  assert.deepEqual(screen.sessionsFetched, ['normal']);
  assert.deepEqual(screen.sessionMessagesFetched, ['session-A']);
  assert.deepEqual(screen.recorded, ['answer']);
  assert.equal(screen.loading, false, '終わったら考え中の表示を消す');
});

test('同期の回答の待ちの間に会話を切り替えたら、終わっても loading を false にしない（会話Bが自分の質問を待っているかもしれない）', async () => {
  const { context, screen } = room({
    post: async ({ switchView, screen: s }) => { switchView(); s.loading = true; return syncAnswer(); },
  });
  await context.handleSendMessageFn();
  assert.equal(screen.loading, true);
});

test('同期の回答の待ちの間に会話を切り替えなければ、終わったら loading を false にする', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  await context.handleSendMessageFn();
  assert.equal(screen.loading, false);
});

test('同期の送信が失敗し、会話を切り替えた後なら、エラーを出さず、質問も入力欄に戻さない', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => { switchView(); throw httpError(504, { message: 'Endpoint request timed out' }); },
  });
  await context.handleSendMessageFn();
  assert.equal(screen.error, '', '会話Bにエラーを出さない');
  assert.equal(screen.input, '', 'Aの質問を会話Bの入力欄に戻さない');
  assert.equal(screen.loading, true, 'Bの読み込み表示は、Bの読み込みに任せる');
});

test('同期の送信が失敗し、会話を切り替えていなければ、これまでどおりエラーを出し、質問を入力欄に戻す', async () => {
  const { context, screen } = room({ post: async () => { throw httpError(504, { message: 'Endpoint request timed out' }); } });
  await context.handleSendMessageFn();
  assert.equal(screen.error, CHAT_SEND_ERROR_MESSAGES.timeout);
  assert.equal(screen.input, '会話Aの質問');
  assert.equal(screen.loading, false);
});

// --- じっくり調べる（/rag/research）---

const researchResponse = (overrides = {}) => ({
  data: {
    userMessageId: 'research-user-A', aiMessageId: 'ai-A', sessionId: 'session-A', responseType: 'answer',
    jobId: 'job-A', status: 'queued', pollAfterMs: 1000, modelFromQuestion: KNOWN_MODEL,
    quota: { remaining: 2, limit: 3 }, ...overrides,
  },
});

test('じっくり調べるの受付が、会話を切り替えた後に届いたら、B の画面・機種・調べる状態を変えず、一覧だけ更新する', async () => {
  const { context, screen } = room({
    post: async ({ url, switchView }) => {
      assert.match(url, /\/rag\/research$/u);
      switchView();
      return researchResponse();
    },
  });
  context.answerMode = 'research';
  await context.handleSendMessageFn();
  assert.deepEqual(screen.messages.map((m) => m.id), ['user-B']);
  assert.equal(screen.selectedModel, '');
  assert.equal(screen.currentSession, null);
  assert.equal(screen.researchJob, null, 'B に A の調べる状態を出さない');
  assert.equal(context.pendingResearchRequestRef.current, null, '保留の送信は、ここで終える');
  assert.deepEqual(screen.researchQuota, { remaining: 2, limit: 3 }, '回数の表示は利用者全体のものなので更新する');
  assert.deepEqual(screen.sessionsFetched, ['normal']);
  assert.deepEqual(screen.sessionMessagesFetched, []);
  assert.equal(screen.loading, true, 'B の読み込み表示は変えない');
});

test('じっくり調べるの受付が、会話を切り替えずに届いたら、これまでどおり調べる状態を出す', async () => {
  const { context, screen } = room({ post: async () => researchResponse() });
  context.answerMode = 'research';
  await context.handleSendMessageFn();
  assert.equal(screen.researchJob.jobId, 'job-A');
  assert.equal(screen.selectedModel, KNOWN_MODEL);
  assert.equal(screen.currentSession, 'session-A');
  assert.equal(screen.loading, false);
});

test('じっくり調べるの送信が失敗し、会話を切り替えた後なら、エラーを出さない', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => { switchView(); throw httpError(429, { error: 'DailyLimitExceeded' }); },
  });
  context.answerMode = 'research';
  await context.handleSendMessageFn();
  assert.equal(screen.error, '');
  assert.equal(screen.input, '');
});

// --- 会話の読み込みと新しい会話：読み込み表示を、切り替えた時点で消す ---

test('会話を利用者が開いたら（stillWanted が無い）、取得を待たずに loading を false にする', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  const pending = context.fetchSessionMessagesFn('session-B', 'normal');
  assert.equal(screen.loading, false, '取得の前に、A の考え中の表示を消す');
  await pending;
});

test('読み直しからの読み込み（stillWanted あり）は、loading に触らない', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  const pending = context.fetchSessionMessagesFn('session-A', 'normal', () => true);
  assert.equal(screen.loading, true);
  await pending;
  assert.equal(screen.loading, true);
});

test('新しい会話を開いたら loading を false にする', () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  context.handleNewSessionFn();
  assert.equal(screen.loading, false);
  assert.equal(screen.currentSession, null);
  assert.equal(screen.messages.length, 0);
});

// --- 会話を開いている途中・読み直しの途中：送らせない（#291 の 2、#295 の 1）---

// 取得を利用者が決めた順に返す。gates[i] を解決するまで、i 回目の取得は返らない
function gatedGet(gates) {
  let call = 0;
  return () => {
    const gate = gates[call];
    call += 1;
    return gate.then(() => ({ data: { messages: [], readOnly: false } }));
  };
}

test('会話を開いている途中（openingSession）は、前の会話に質問を送らず、入力欄の質問も消さない', async () => {
  let posted = false;
  const { context, screen } = room({ post: async () => { posted = true; return syncAnswer(); } });
  context.openingSession = true;
  await context.handleSendMessageFn();
  assert.equal(posted, false, '開いている会話（B）が決まる前に、A の会話へ送らない');
  assert.equal(screen.messages.length, 0);
  assert.equal(screen.input, '', '送っていないので、入力欄の質問を書き換えない・空にしない');
});

test('利用者が会話を開いている間は openingSession を true にし、読み込みが終わったら false に戻す', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { context, screen } = room({ post: async () => syncAnswer(), get: gatedGet([gate]) });
  const pending = context.fetchSessionMessagesFn('session-B', 'normal');
  assert.equal(screen.openingSession, true, '読み込みの間は送らせない');
  release();
  assert.equal(await pending, 'ok');
  assert.equal(screen.openingSession, false);
});

test('会話を開くのが失敗したら、openingSession を false に戻して送れるようにする', async () => {
  const { context, screen } = room({
    post: async () => syncAnswer(),
    get: async () => { throw httpError(500, {}); },
  });
  assert.equal(await context.fetchSessionMessagesFn('session-B', 'normal'), 'failed');
  assert.equal(screen.openingSession, false);
});

test('読み直しからの読み込み（stillWanted あり）は、openingSession に触らない', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  await context.fetchSessionMessagesFn('session-A', 'normal', () => true);
  assert.equal(screen.openingSession, false);
});

test('二つの会話を続けて開いたら、先の読み込みが終わっても、後の読み込みが終わるまで送らせない', async () => {
  let releaseFirst;
  let releaseSecond;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  const { context, screen } = room({ post: async () => syncAnswer(), get: gatedGet([first, second]) });
  const pendingFirst = context.fetchSessionMessagesFn('session-B', 'normal');
  const pendingSecond = context.fetchSessionMessagesFn('session-C', 'normal');
  releaseFirst();
  assert.equal(await pendingFirst, 'failed', '追い越された読み込みは画面に出さない');
  assert.equal(screen.openingSession, true, '後の会話を開いている間は、まだ送らせない');
  releaseSecond();
  assert.equal(await pendingSecond, 'ok');
  assert.equal(screen.openingSession, false);
});

test('保存された回答を読み直している間（recovering）は、同じ会話でも次の質問を送らない', async () => {
  let posted = false;
  const { context, screen } = room({ post: async () => { posted = true; return syncAnswer(); } });
  context.recovering = true;
  context.loading = false;
  await context.handleSendMessageFn();
  assert.equal(posted, false);
  assert.equal(screen.messages.length, 0);
});

// --- 送信の画面から切り出した小さな関数（画面の state に触らない）---

test('送る絞り込み: 法令モードは絞り込まず、通常は選んだ分類と機種だけを送る', () => {
  assert.deepEqual(effectiveChatFilters(true, ['x'], KNOWN_MODEL), {});
  assert.deepEqual(effectiveChatFilters(false, [], ''), { category: undefined, modelType: undefined });
  assert.deepEqual(effectiveChatFilters(false, ['a'], KNOWN_MODEL), { category: ['a'], modelType: KNOWN_MODEL });
});

test('最初の調べる状態は、受付の応答から作り、進み具合は 0 から始める', () => {
  assert.deepEqual(initialResearchJob({ jobId: 'job-A', sessionId: 's', status: 'running' }), {
    jobId: 'job-A', sessionId: 's', status: 'running', stage: 'queued',
    progress: { step: 0, totalSteps: 6, searchesDone: 0, searchesTotal: 0 },
  });
  assert.equal(initialResearchJob({ jobId: 'job-B' }).status, 'queued');
});

// --- #303 のレビュー（itai 2026-12-08）: A〜E ---

test('A: 元の会話に戻って待っていたら、切り替えた後に届いた回答を、保存済みの履歴から読み込み直して出す', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => {
      switchView(); // B を開く
      switchView(); // A を開き直す（履歴は回答の保存より前に返った）
      context.shownViewRef.current = { session: 'session-A', idle: true };
      return syncAnswer();
    },
  });
  await context.handleSendMessageFn();
  assert.deepEqual(screen.sessionMessagesFetched, ['session-A'], 'A を読み込み直して、保存済みの回答を出す');
  assert.equal(typeof screen.reloadStillWanted, 'function', '利用者が開いた扱いにしない（読み込みの番号・loading に触らない）');
  context.shownViewRef.current = { session: 'session-A', idle: false };
  assert.equal(screen.reloadStillWanted(), false, '返る前に次の質問を送ったら、その画面を書き換えない');
  assert.deepEqual(screen.sessionsFetched, ['normal']);
  assert.equal(screen.loading, true, '切り替えた後なので、読み込み表示は今の画面に任せる');
});

test('A: 元の会話に戻っていても、次の質問を待っている間は読み込み直さない（その「考え中...」を消さない）', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => {
      switchView(); switchView();
      context.shownViewRef.current = { session: 'session-A', idle: false };
      return syncAnswer();
    },
  });
  await context.handleSendMessageFn();
  assert.deepEqual(screen.sessionMessagesFetched, []);
});

test('A: 別の会話（B）を開いたままなら、A を読み込み直さない', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => {
      switchView();
      context.shownViewRef.current = { session: 'session-B', idle: true };
      return syncAnswer();
    },
  });
  await context.handleSendMessageFn();
  assert.deepEqual(screen.sessionMessagesFetched, []);
});

test('B: 切り替えた後に 29 秒で切れたら、エラーは出さず、一覧を更新して新しい会話を出す', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => { switchView(); throw httpError(504, { message: 'Endpoint request timed out' }); },
  });
  await context.handleSendMessageFn();
  assert.equal(screen.error, '');
  assert.deepEqual(screen.sessionsFetched, ['normal']);
});

test('B: じっくり調べるの送信が、切り替えた後に失敗しても、一覧は通常モードで更新する', async () => {
  const { context, screen } = room({
    post: async ({ switchView }) => { switchView(); throw httpError(500, {}); },
  });
  context.answerMode = 'research';
  context.ragMode = 'law';
  context.handleSendMessageFn = compile(handleSendMessage, context);
  await context.handleSendMessageFn();
  assert.deepEqual(screen.sessionsFetched, ['normal']);
});

test('1: トークン取得中に会話を切り替えたら、古い送信をストリームへ流さず同期 API で保存する', async () => {
  let releaseToken;
  const tokenGate = new Promise((resolve) => { releaseToken = resolve; });
  const requests = [];
  const { context, screen, switchView } = room({
    getToken: () => tokenGate,
    post: async ({ url, body }) => { requests.push({ url, body }); return syncAnswer(); },
  });
  let streamCalls = 0;
  context.streamingAllowedFor = () => true;
  context.runStream = async () => { streamCalls += 1; return 'fallback'; };
  context.handleSendMessageFn = compile(handleSendMessage, context);

  const sending = context.handleSendMessageFn();
  switchView();
  releaseToken('synthetic-token');
  await sending;

  assert.equal(streamCalls, 0, 'stale view must not start or overwrite the active stream');
  assert.equal(requests.length, 1, 'the submitted question still reaches the synchronous save path');
  assert.match(requests[0].url, /\/rag\/query$/u);
  assert.equal(requests[0].body.query, '会話Aの質問');
  assert.deepEqual(screen.messages.map((message) => message.id), ['user-B'], 'A response stays out of B');
  assert.deepEqual(screen.sessionsFetched, ['normal'], 'refresh the list so the saved conversation remains reachable');
});

test('2: 同じ会話でのじっくり調べる再試行は同じ ID、新しい会話では新しい ID を使う', async () => {
  const requestIds = [];
  let requestNumber = 0;
  const { context } = room({
    post: async ({ body }) => {
      requestIds.push(body.clientRequestId);
      requestNumber += 1;
      if (requestNumber === 1) throw httpError(500, {});
      return researchResponse();
    },
  });
  context.answerMode = 'research';
  context.crypto.randomUUID = () => `synthetic-${requestNumber}-${requestIds.length}`;

  await context.handleSendMessageFn();
  await context.handleSendMessageFn(); // 同じ会話で再試行
  context.handleNewSessionFn();
  await context.handleSendMessageFn(); // 新しい会話から同じ質問

  assert.equal(requestIds[0], requestIds[1], 'same-view retry preserves the idempotency ID');
  assert.notEqual(requestIds[1], requestIds[2], 'new chat creates an independent request ID');
});

test('C: 新しい会話の回答の後、一覧を待つ間に「新しいチャット」を押したら、前の会話を開き直さない', async () => {
  const { context, screen } = room({ post: async () => syncAnswer() });
  context.fetchSessions = (mode) => {
    screen.sessionsFetched.push(mode);
    context.handleNewSessionFn();
    return Promise.resolve();
  };
  await context.handleSendMessageFn();
  assert.deepEqual(screen.sessionMessagesFetched, [], '前の会話を開かない（新しいチャットで送った質問を消さない）');
  assert.equal(screen.currentSession, null);
});

test('D: 会話を開いている途中に「新しいチャット」を押したら、送れるように戻し、後から返った履歴でその会話を開かない', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { context, screen } = room({ post: async () => syncAnswer(), get: gatedGet([gate]) });
  const opening = context.fetchSessionMessagesFn('session-X', 'normal');
  assert.equal(screen.openingSession, true);
  context.handleNewSessionFn();
  assert.equal(screen.openingSession, false, '新しいチャットでは、すぐ送れる');
  release();
  assert.equal(await opening, 'failed');
  assert.equal(screen.currentSession, null, '後から返った履歴で会話Xを開かない');
  assert.equal(screen.messages.length, 0);
  assert.equal(screen.openingSession, false);
});

test('E: 切り替えた後に届いたじっくり調べるの受付は、切り替え先で次に送った質問の送り直し用の ID を消さない', async () => {
  const next = { query: '会話Bの質問', sessionId: 'session-B', clientRequestId: 'next-request', userMessageId: 'u-next' };
  const { context, screen } = room({
    post: async ({ switchView }) => {
      switchView();
      context.pendingResearchRequestRef.current = next;
      return researchResponse();
    },
  });
  context.answerMode = 'research';
  context.pendingResearchRequestRef.current = null;
  context.handleSendMessageFn = compile(handleSendMessage, context);
  await context.handleSendMessageFn();
  assert.equal(context.pendingResearchRequestRef.current, next);
  assert.deepEqual(screen.sessionsFetched, ['normal']);
});

test('E: 切り替えた後に届いたじっくり調べるの受付が自分の ID のままなら、送り直し用の ID を消す', async () => {
  const { context } = room({
    post: async ({ switchView }) => { switchView(); return researchResponse(); },
  });
  context.answerMode = 'research';
  context.pendingResearchRequestRef.current = null;
  context.handleSendMessageFn = compile(handleSendMessage, context);
  await context.handleSendMessageFn();
  assert.equal(context.pendingResearchRequestRef.current, null);
});


// #303 の同期経路への切り替えと #311 の一覧の印を、実際の画面・hook の関数でつなぐ。
test('遅いトークン取得後の同期送信が 504 になっても、切替先は変えず、新規会話の一覧を確かめ直す', async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };
  const token = deferred(), postStarted = deferred(), postResult = deferred();
  const watchStarted = deferred(), watchWait = deferred(), watchDone = deferred();
  const tracker = createNewConversationTracker();
  const view = createViewTracker(() => 'request-A');
  let ids = [], alive = true, streamCalls = 0;
  const displayedLists = [];
  const { context, screen } = room({
    getToken: () => token.promise,
    post: async ({ url, body }) => {
      postStarted.resolve({ url, body });
      await postResult.promise;
      throw httpError(504, { message: 'Endpoint request timed out' });
    },
  });
  const hookAst = sourceOf('../src/hooks/useRagStream.ts');
  const hookContext = {
    view, newConversation: () => tracker, setStreamActive() {}, setRecovering() {},
    ownReloadRef: { current: false }, latestRef: { current: { currentSession: null, ragMode: 'normal',
      handleAuthenticationError: () => false,
      fetchSessions: async () => {
        const appliedIds = [...ids];
        displayedLists.push(appliedIds);
        if (appliedIds.length) alive = false;
        return appliedIds;
      },
    } },
    aliveRef: { get current() { return alive; } }, watchingRef: { current: new Set() },
    runRef: { current: null }, recoveryRef: { current: null }, abortRef: { current: null },
    NEW_CONVERSATION_WATCH_MAX_ATTEMPTS: 2, NEW_CONVERSATION_WATCH_INTERVAL_MS: 5000, STEP_TIMEOUT_MS: 12000,
    sleep: (ms) => {
      if (ms !== 5000) return new Promise(() => {});
      watchStarted.resolve();
      return watchWait.promise;
    },
    listSessionIds: async () => [...ids],
    refreshSessionsWhileWaiting: (options) => {
      const pending = refreshSessionsWhileWaiting(options);
      pending.then(watchDone.resolve);
      return pending;
    },
  };
  for (const name of ['watchWaitingConversations', 'watchLeftConversations', 'detachStream', 'issueRequestId']) {
    hookContext[name] = compile(findVariable(hookAst, name), hookContext);
  }
  context.issueRequestId = hookContext.issueRequestId;
  context.detachStream = hookContext.detachStream;
  context.streamingAllowedFor = () => true;
  context.runStream = async () => { streamCalls += 1; return 'handled'; };
  const sending = context.handleSendMessageFn();
  context.handleNewSessionFn();
  screen.messages = [{ id: 'user-B', role: 'user', content: '会話Bの質問' }];
  screen.loading = true; // B の送信はまだ待っている
  token.resolve('synthetic-token');
  const request = await postStarted.promise;
  assert.match(request.url, /\/rag\/query$/u);
  assert.equal(request.body.sessionId, null);
  assert.equal(request.body.query, '会話Aの質問');
  assert.equal(streamCalls, 0);
  assert.equal(tracker.waiting()[0]?.scope, 'normal', '#311 の印が手放した新規会話を追う');
  postResult.resolve(); // Gateway の 29 秒上限を模擬する
  await sending;
  assert.deepEqual(screen.messages.map((message) => message.id), ['user-B']);
  assert.equal(screen.error, '');
  assert.equal(screen.input, '');
  assert.equal(screen.loading, true);
  assert.equal(screen.streamingMessageId, null);
  await watchStarted.promise; // 初回の一覧更新が終わってから保存される
  assert.deepEqual(displayedLists, [[]]);
  ids = ['session-A']; // Lambda が 504 の後に保存した
  watchWait.resolve();
  await watchDone.promise;
  assert.deepEqual(displayedLists, [[], ['session-A']], '後から保存された会話を一覧に出す');
  assert.equal(screen.error, '');
  assert.equal(screen.loading, true);
});
