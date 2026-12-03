import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import axios from 'axios';
import {
  CHAT_QUERY_MAX_LENGTH,
  CHAT_SEND_ERROR_MESSAGES,
  SERVER_MESSAGE_ERROR_NAMES,
  chatSendErrorMessage,
} from '../src/lib/chat-send-error.mjs';

const httpError = (status, data) => Object.assign(new axios.AxiosError('failed'), { response: { status, data } });

// 利用者に出してはいけない文字列（Gateway・axios・rag の英語、内部の語）
const FORBIDDEN_FRAGMENTS = [
  'Endpoint request timed out', 'Too Many Requests', 'Forbidden', 'Internal server error', 'Network Error',
  'Query must be at most', 'Session not found', 'Request failed', 'Unknown error', 'http', 'Exception',
];

function assertUserFacing(text) {
  assert.equal(typeof text, 'string');
  assert.ok(/[぀-ヿ]/u.test(text), `${text} must be Japanese`);
  for (const fragment of FORBIDDEN_FRAGMENTS) assert.ok(!text.includes(fragment), `${text} must not include ${fragment}`);
}

// --- 送信の失敗の文 ---

test('送信の失敗: Gateway・axios・rag の英語の本文は、状態コードごとの日本語の固定の文に替える', () => {
  const cases = [
    [httpError(504, { message: 'Endpoint request timed out' }), 'timeout'],
    [httpError(429, { message: 'Too Many Requests' }), 'rateLimited'],
    [httpError(403, { message: 'Forbidden' }), 'forbidden'],
    [httpError(403, { Message: 'User: anonymous is not authorized to perform: execute-api:Invoke on resource: arn:aws:execute-api:synthetic' }), 'forbidden'],
    [httpError(502, { message: 'Internal server error' }), 'serverError'],
    [httpError(500, { error: 'InternalServerError', message: 'An unexpected error occurred' }), 'serverError'],
    [httpError(503, { message: 'Service Unavailable' }), 'unavailable'],
    [httpError(404, { error: 'NotFound', message: 'Session not found' }), 'sessionNotFound'],
    // 経路が無い時の 404（設定の誤りなど）は、会話が見つからない案内にしない
    [httpError(404, '<html>Not Found</html>'), 'unknown'],
    [httpError(404, { message: 'Not Found' }), 'unknown'],
    // 同じ NotFound の名前でも、会話が無いと言っていない 404（機能が無効な時など）は会話の案内にしない
    [httpError(404, { error: 'NotFound' }), 'unknown'],
    [httpError(400, { error: 'ValidationError', message: 'Query is required' }), 'emptyQuery'],
    [httpError(400, { error: 'ValidationError', message: 'filters must be an object' }), 'badRequest'],
    [httpError(409, { error: 'Conflict', message: 'conflict' }), 'badRequest'],
    [httpError(418, 'teapot'), 'badRequest'],
    [httpError(504, '<html>Gateway Timeout</html>'), 'timeout'],
  ];
  for (const [err, kind] of cases) {
    const text = chatSendErrorMessage(err, { query: '短い質問' });
    assert.equal(text, CHAT_SEND_ERROR_MESSAGES[kind], `${err.response.status} → ${kind}`);
    assertUserFacing(text);
  }
});

test('送信の失敗: 字数の上限は rag の RAG_QUERY_MAX_LENGTH と同じ 2,000 文字で、文字（コードポイント）で数える', () => {
  const rag = readFileSync(new URL('../../lambda/rag/rag-function/app.py', import.meta.url), 'utf8');
  assert.match(rag, new RegExp(`^RAG_QUERY_MAX_LENGTH = ${CHAT_QUERY_MAX_LENGTH}$`, 'mu'));
  // サーバーが字数の超過と答えた時は、その理由で見分ける（送った質問の数え方に頼らない）
  const err = httpError(400, { error: 'ValidationError', message: 'Query must be at most 2000 characters' });
  assert.equal(chatSendErrorMessage(err, { query: 'あ'.repeat(2001) }), CHAT_SEND_ERROR_MESSAGES.tooLong);
  assert.equal(chatSendErrorMessage(err), CHAT_SEND_ERROR_MESSAGES.tooLong);
  // 空白だけの長い入力は、サーバーでは「質問が無い」になる。字数の案内にしない
  const required = httpError(400, { error: 'ValidationError', message: 'Query is required' });
  assert.equal(chatSendErrorMessage(required, { query: ''.repeat(2001) }), CHAT_SEND_ERROR_MESSAGES.emptyQuery);
  // 理由の文が無い 400 の時だけ、送った質問の字数で判定する
  const bare = httpError(400, {});
  assert.equal(chatSendErrorMessage(bare, { query: 'あ'.repeat(2001) }), CHAT_SEND_ERROR_MESSAGES.tooLong);
  // サロゲートペアの文字 2,000 個は JS の length では 4,000 だが、サーバーでは 2,000 文字（上限内）
  assert.equal(chatSendErrorMessage(bare, { query: '𠮷'.repeat(2000) }), CHAT_SEND_ERROR_MESSAGES.badRequest);
  assert.equal(chatSendErrorMessage(bare), CHAT_SEND_ERROR_MESSAGES.badRequest);
  assert.ok(CHAT_SEND_ERROR_MESSAGES.tooLong.includes('2,000 文字以内'));
});

test('送信の失敗: 応答が無い（通信の失敗）と、分からない失敗は別の文にする', () => {
  const network = Object.assign(new axios.AxiosError('Network Error', 'ERR_NETWORK'), { request: {} });
  assert.equal(chatSendErrorMessage(network), CHAT_SEND_ERROR_MESSAGES.network);
  assert.equal(chatSendErrorMessage(Object.assign(new Error('x'), { name: 'NetworkError' })), CHAT_SEND_ERROR_MESSAGES.network);
  for (const err of [new TypeError('Cannot read properties of undefined'), undefined, null, 'boom', {}]) {
    assert.equal(chatSendErrorMessage(err), CHAT_SEND_ERROR_MESSAGES.unknown);
  }
  for (const text of Object.values(CHAT_SEND_ERROR_MESSAGES)) assertUserFacing(text);
});

test('送信の失敗: サーバーが日本語で返す文は、決めた名前の時だけそのまま出す', () => {
  const passed = [
    [500, 'InternalServerError', '処理に失敗しました。時間をおいて再度お試しください。'],
    [429, 'TooManyRequests', '短時間にリクエストが集中したため一時的に制限しています。数分おいて再度お試しください。'],
    [403, 'FeatureUnavailable', '法令モードは利用できません'],
    [409, 'SessionModeMismatch', 'このチャットモードでは既存セッションを再利用できません'],
    [409, 'SenpaiConversationMismatch', 'このセッションは別の相談に属しています'],
    [503, 'KnowledgeUnavailable', 'ノウハウ検索を利用できません。時間をおいて再度お試しください。'],
    [503, 'GenerationTimeout', '回答の作成に時間がかかりすぎたため、中断しました。少し待ってから、もう一度お試しください。'],
  ];
  assert.deepEqual([...SERVER_MESSAGE_ERROR_NAMES].sort(), passed.map(([, name]) => name).sort());
  for (const [status, error, message] of passed) {
    assert.equal(chatSendErrorMessage(httpError(status, { error, message })), message);
  }
  // 名前が一覧に無い・英語・URL を含む・長すぎる文は通さない
  assert.equal(chatSendErrorMessage(httpError(500, { error: 'Boom', message: '内部の例外の文' })), CHAT_SEND_ERROR_MESSAGES.serverError);
  assert.equal(chatSendErrorMessage(httpError(503, { error: 'KnowledgeUnavailable', message: 'index missing' })), CHAT_SEND_ERROR_MESSAGES.unavailable);
  assert.equal(chatSendErrorMessage(httpError(500, { error: 'InternalServerError', message: '詳細は https://example.invalid を参照' })), CHAT_SEND_ERROR_MESSAGES.serverError);
  assert.equal(chatSendErrorMessage(httpError(500, { error: 'InternalServerError', message: 'あ'.repeat(201) })), CHAT_SEND_ERROR_MESSAGES.serverError);
  assert.equal(chatSendErrorMessage(httpError(500, { error: 'InternalServerError', message: '   ' })), CHAT_SEND_ERROR_MESSAGES.serverError);
});

// --- 画面のコードを取り出して動かす（chat-auth-expiry.test.mjs と同じやり方） ---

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

test('チャットの送信の失敗: 画面は chatSendErrorMessage の文を出し、本文の英語をそのまま出さない', async () => {
  for (const [answerMode, err, expected] of [
    ['normal', httpError(504, { message: 'Endpoint request timed out' }), CHAT_SEND_ERROR_MESSAGES.timeout],
    ['normal', httpError(400, { error: 'ValidationError', message: 'Query must be at most 2000 characters' }), CHAT_SEND_ERROR_MESSAGES.tooLong],
    ['normal', httpError(500, { error: 'InternalServerError', message: '処理に失敗しました。時間をおいて再度お試しください。' }), '処理に失敗しました。時間をおいて再度お試しください。'],
    ['research', httpError(403, { message: 'Forbidden' }), CHAT_SEND_ERROR_MESSAGES.forbidden],
    ['research', httpError(429, { error: 'DailyLimitExceeded' }), 'じっくり調査の本日の回数上限に達しました'],
  ]) {
    const errors = [];
    const context = {
      Error, axios: { isAxiosError: axios.isAxiosError, post: async () => { throw err; }, get: async () => ({ data: {} }) },
      crypto: { randomUUID: () => 'synthetic-request' },
      console: { error() {} },
      document: { visibilityState: 'visible' },
      router: { replace() {} },
      loginRedirectedRef: { current: false },
      researchPollerRef: { current: { stopAll() {} } },
      pendingResearchRequestRef: { current: null },
      setError: (value) => { if (value) errors.push(value); },
      setLoading() {}, setIsLoadingSessions() {}, setResearchJob() {}, setResearchRateLimited() {}, setResearchQuota() {},
      setMessages() {}, setInput() {}, textareaRef: { current: null },
      ragMode: 'normal', answerMode, researchModeAvailable: true,
      RESEARCH_MODE_SETTING: 'beta', loading: false, researchIsRunning: false,
      userId: 'synthetic-user', readOnlySession: false, input: answerMode === 'normal' && expected === CHAT_SEND_ERROR_MESSAGES.tooLong ? 'あ'.repeat(2001) : '質問',
      currentSession: null, isLawMode: false, selectedCategories: [], selectedModel: '',
      researchSources: ['document'], researchQuota: null,
      CHAT_API_URL: 'https://chat.invalid', RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token',
      handleAuthenticationError: () => false,
      chatSendErrorMessage,
    };
    await import('../src/lib/research-sources.mjs').then((m) => Object.assign(context, m));
    await import('../src/lib/chat-message-order.mjs').then((m) => Object.assign(context, m));
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    assert.deepEqual(errors, [expected], `${answerMode} ${err.response.status}`);
  }
});

test('チャットを開いた時の確認に失敗した後に送信すると、何も送らずに再読み込みの案内を出す', async () => {
  const { PAGE_LOAD_FAILED_MESSAGE } = await import('../src/lib/signed-out-error.mjs');
  for (const [isLoadingSessions, expected] of [[false, [PAGE_LOAD_FAILED_MESSAGE]], [true, []]]) {
    const errors = [];
    let posts = 0;
    const context = {
      axios: { post: async () => { posts += 1; return { data: {} }; } },
      setError: (value) => { if (value) errors.push(value); },
      // 利用者が分からない（確認に失敗した後。読み込み中は isLoadingSessions が true）
      userId: '', isLoadingSessions, input: '質問', loading: false, researchIsRunning: false, readOnlySession: false,
      PAGE_LOAD_FAILED_MESSAGE,
    };
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    assert.deepEqual(errors, expected, `isLoadingSessions=${isLoadingSessions}`);
    assert.equal(posts, 0);
  }
});
