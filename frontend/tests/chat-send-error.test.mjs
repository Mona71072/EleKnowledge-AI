import test from 'node:test';
import { effectiveChatFilters, initialResearchJob } from '../src/lib/chat-send-helpers.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import axios from 'axios';
import {
  CHAT_QUERY_MAX_LENGTH,
  CHAT_SEND_ERROR_MESSAGES,
  RESEARCH_SEND_ERROR_MESSAGES,
  SERVER_MESSAGE_ERROR_NAMES,
  chatSendErrorMessage,
  isChatQueryTooLong,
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
    [429, 'TooManyRequests', '短時間にリクエストが集中したため一時的に制限しています。1 分ほどおいて再度お試しください。'],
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

test('調査受付の404は固定理由がある場合だけ会話の案内を出す', () => {
  for (const data of [
    { error: 'NotFound' },
    { error: 'NotFound', reason: 'Other' },
    { error: 'Other', reason: 'ResearchSessionUnavailable' },
    { error: 'NotFound', reason: '<script>private</script>' },
  ]) {
    assert.equal(chatSendErrorMessage(httpError(404, data)), CHAT_SEND_ERROR_MESSAGES.unknown);
  }
  assert.equal(
    chatSendErrorMessage(httpError(404, { error: 'NotFound', reason: 'ResearchSessionUnavailable' })),
    CHAT_SEND_ERROR_MESSAGES.sessionNotFound,
  );
});

test('チャットの送信の失敗: 画面は chatSendErrorMessage の文を出し、本文の英語をそのまま出さない', async () => {
  for (const [answerMode, err, expected] of [
    ['normal', httpError(504, { message: 'Endpoint request timed out' }), CHAT_SEND_ERROR_MESSAGES.timeout],
    ['normal', httpError(400, { error: 'ValidationError', message: 'Query must be at most 2000 characters' }), CHAT_SEND_ERROR_MESSAGES.tooLong],
    ['normal', httpError(500, { error: 'InternalServerError', message: '処理に失敗しました。時間をおいて再度お試しください。' }), '処理に失敗しました。時間をおいて再度お試しください。'],
    ['research', httpError(403, { message: 'Forbidden' }), CHAT_SEND_ERROR_MESSAGES.forbidden],
    ['research', httpError(404, { error: 'NotFound', reason: 'ResearchSessionUnavailable' }), CHAT_SEND_ERROR_MESSAGES.sessionNotFound],
    ['research', httpError(429, { error: 'DailyLimitExceeded' }), RESEARCH_SEND_ERROR_MESSAGES.DailyLimitExceeded],
    ['research', httpError(409, { error: 'ResearchAlreadyRunning' }), RESEARCH_SEND_ERROR_MESSAGES.ResearchAlreadyRunning],
    ['research', httpError(503, { error: 'ResearchUnavailable' }), RESEARCH_SEND_ERROR_MESSAGES.ResearchUnavailable],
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
      setMessages() {}, setInput() {}, textareaRef: { current: null }, viewEpochRef: { current: 0 }, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {},
      ragMode: 'normal', answerMode, researchModeAvailable: true,
      RESEARCH_MODE_SETTING: 'beta', loading: false, researchIsRunning: false,
      userId: 'synthetic-user', readOnlySession: false, input: answerMode === 'normal' && expected === CHAT_SEND_ERROR_MESSAGES.tooLong ? 'あ'.repeat(2001) : '質問',
      currentSession: null, isLawMode: false, selectedCategories: [], selectedModel: '',
      researchSources: ['document'], researchQuota: null,
      CHAT_API_URL: 'https://chat.invalid', RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token',
      handleAuthenticationError: () => false,
      resumeResearchJob: async () => {},
      chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, isChatQueryTooLong, effectiveChatFilters, initialResearchJob,
      // 届いた順に出す処理（#250）は、ここでは使わない設定にする
      streamingAllowedFor: () => false, runStream: async () => 'fallback', detachStream() {},
      // 29 秒の上限で切れた時の読み直し（#255）は、ここでは起きない設定にする
      recovering: false, recoverTimedOut: () => false, issueRequestId: () => 'synthetic-request-id',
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
      userId: '', isLoadingSessions, input: '質問', loading: false, recovering: false, openingSession: false, researchIsRunning: false, readOnlySession: false,
      PAGE_LOAD_FAILED_MESSAGE,
    };
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    assert.deepEqual(errors, expected, `isLoadingSessions=${isLoadingSessions}`);
    assert.equal(posts, 0);
  }
});

test('送信の前: 字数の上限を超えた質問は送らずに案内し、入力欄の質問は消さない', async () => {
  assert.equal(isChatQueryTooLong('あ'.repeat(CHAT_QUERY_MAX_LENGTH)), false);
  assert.equal(isChatQueryTooLong('あ'.repeat(CHAT_QUERY_MAX_LENGTH + 1)), true);
  // rag と同じく、サロゲートペアは 1 文字・空白も数える
  assert.equal(isChatQueryTooLong('𠮷'.repeat(CHAT_QUERY_MAX_LENGTH)), false);
  assert.equal(isChatQueryTooLong(' '.repeat(CHAT_QUERY_MAX_LENGTH + 1)), true);
  assert.equal(isChatQueryTooLong(null), false);

  for (const [answerMode, expectedPosts] of [['normal', 0], ['research', 1]]) {
    const errors = [];
    const inputs = [];
    let posts = 0;
    const context = {
      Error, axios: { isAxiosError: axios.isAxiosError, post: async () => { posts += 1; return { data: { jobId: 'synthetic-job', sessionId: 's' } }; }, get: async () => ({ data: {} }) },
      crypto: { randomUUID: () => 'synthetic-request' }, console: { error() {} }, document: { visibilityState: 'visible' },
      researchPollerRef: { current: { start() {}, stopAll() {} } }, pendingResearchRequestRef: { current: null }, viewEpochRef: { current: 0 }, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {},
      setError: (value) => { if (value) errors.push(value); }, setInput: (value) => inputs.push(value),
      setLoading() {}, setResearchJob() {}, setResearchRateLimited() {}, setResearchQuota() {}, setMessages() {}, setCurrentSession() {},
      setSelectedModel() {}, setModelPickedFromQuestion() {}, modelFromQuestionToSelect: () => '', fetchSessions: async () => {},
      textareaRef: { current: null }, ragMode: 'normal', answerMode, researchModeAvailable: true,
      loading: false, researchIsRunning: false, userId: 'synthetic-user', readOnlySession: false, isLoadingSessions: false,
      input: 'あ'.repeat(CHAT_QUERY_MAX_LENGTH + 1), currentSession: 'synthetic-session', isLawMode: false,
      selectedCategories: [], selectedModel: '', researchSources: ['document'], researchQuota: null,
      RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token', handleAuthenticationError: () => false,
      chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, isChatQueryTooLong, effectiveChatFilters, initialResearchJob,
      // 届いた順に出す処理（#250）は、ここでは使わない設定にする
      streamingAllowedFor: () => false, runStream: async () => 'fallback', detachStream() {},
      // 29 秒の上限で切れた時の読み直し（#255）は、ここでは起きない設定にする
      recovering: false, recoverTimedOut: () => false, issueRequestId: () => 'synthetic-request-id',
    };
    await import('../src/lib/research-sources.mjs').then((m) => Object.assign(context, m));
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    assert.equal(posts, expectedPosts, answerMode);
    if (answerMode === 'normal') {
      assert.deepEqual(errors, [CHAT_SEND_ERROR_MESSAGES.tooLong]);
      assert.deepEqual(inputs, [], '入力欄を空にしない');
    }
  }
});

test('送信の失敗: 打った質問を入力欄に戻す（その間に打ち始めた文があれば上書きしない。会話を切り替えていたら戻さない）', async () => {
  for (const switched of [false, true]) {
  for (const [answerMode, err] of [
    ['normal', httpError(504, { message: 'Endpoint request timed out' })],
    ['normal', Object.assign(new axios.AxiosError('Network Error', 'ERR_NETWORK'), { request: {} })],
    ['research', httpError(429, { error: 'DailyLimitExceeded' })],
  ]) {
    let input = '';
    // 応答を待つ間に、別の会話を開く・新規チャットを押す（画面は番号を進める）
    const viewEpochRef = { current: 0 };
    const context = {
      Error, axios: { isAxiosError: axios.isAxiosError, post: async () => { if (switched) viewEpochRef.current += 1; throw err; }, get: async () => ({ data: {} }) },
      crypto: { randomUUID: () => 'synthetic-request' }, console: { error() {} }, document: { visibilityState: 'visible' },
      researchPollerRef: { current: { stopAll() {} } }, pendingResearchRequestRef: { current: null },
      setError() {}, setInput: (value) => { input = typeof value === 'function' ? value(input) : value; },
      setLoading() {}, setResearchJob() {}, setResearchRateLimited() {}, setResearchQuota() {}, setMessages() {},
      textareaRef: { current: null }, ragMode: 'normal', answerMode, researchModeAvailable: true,
      loading: false, researchIsRunning: false, userId: 'synthetic-user', readOnlySession: false, isLoadingSessions: false,
      input: '盤の据付の基準は？', currentSession: null, isLawMode: false,
      selectedCategories: [], selectedModel: '', researchSources: ['document'], researchQuota: null,
      RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token', handleAuthenticationError: () => false, resumeResearchJob: async () => {},
      viewEpochRef, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {},
      fetchSessions: async () => {}, // 切り替えた後の失敗は、一覧だけ更新する（#303 B）
      chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, isChatQueryTooLong, effectiveChatFilters, initialResearchJob,
      // 届いた順に出す処理（#250）は、ここでは使わない設定にする
      streamingAllowedFor: () => false, runStream: async () => 'fallback', detachStream() {},
      // 29 秒の上限で切れた時の読み直し（#255）は、ここでは起きない設定にする
      recovering: false, recoverTimedOut: () => false, issueRequestId: () => 'synthetic-request-id',
    };
    await import('../src/lib/research-sources.mjs').then((m) => Object.assign(context, m));
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    // 応答を待つ間に別の会話へ切り替えていたら、古い送信の質問を今の入力欄へ戻さない
    assert.equal(input, switched ? '' : '盤の据付の基準は？', `${answerMode} ${err.response?.status ?? 'network'} switched=${switched}`);
  }
  }
  // 戻す処理は、入力欄が空の時だけ質問を入れる
  const restore = /if \(!recoveringAnswer && viewEpochRef\.current === viewEpoch\) setInput\(\(current\) => current \|\| input\)/u;
  assert.match(chatAst.getFullText(), restore);
});

test('じっくり調べるの受付の失敗の文: 次に何をすればよいかを含み、英語を含まない', () => {
  for (const text of Object.values(RESEARCH_SEND_ERROR_MESSAGES)) {
    assertUserFacing(text);
    assert.match(text, /ください。$/u);
  }
});

test('ストリーミングの失敗も、同期の送信と同じ文にする（サーバー・Gateway の英語の文を出さない）', async () => {
  const { chatStreamHttpErrorMessage, chatStreamErrorEventMessage } = await import('../src/lib/chat-send-error.mjs');
  assert.equal(chatStreamHttpErrorMessage(429, { message: 'Too Many Requests' }), CHAT_SEND_ERROR_MESSAGES.rateLimited);
  assert.equal(chatStreamHttpErrorMessage(504, { message: 'Endpoint request timed out' }), CHAT_SEND_ERROR_MESSAGES.timeout);
  assert.equal(chatStreamHttpErrorMessage(502, null), CHAT_SEND_ERROR_MESSAGES.serverError);
  assert.equal(
    chatStreamHttpErrorMessage(400, { error: 'ValidationError', message: 'Query must be at most 2000 characters' }),
    CHAT_SEND_ERROR_MESSAGES.tooLong,
  );
  // 途中で届く error のイベント: サーバーが用意した日本語の文は通し、それ以外は固定の文にする
  const prepared = '処理に失敗しました。時間をおいて再度お試しください。';
  assert.equal(chatStreamErrorEventMessage({ error: 'InternalServerError', message: prepared }), prepared);
  assert.equal(chatStreamErrorEventMessage({ message: 'Unknown error' }), CHAT_SEND_ERROR_MESSAGES.serverError);
  assert.equal(chatStreamErrorEventMessage(null), CHAT_SEND_ERROR_MESSAGES.serverError);

  const hook = readFileSync(new URL('../src/hooks/useRagStream.ts', import.meta.url), 'utf8');
  assert.equal(hook.includes('エラーが発生しました:'), false, '本文の英語をそのまま出す形を残さない');
  assert.match(hook, /setError\(chatStreamHttpErrorMessage\(outcome\.status, outcome\.body/);
  assert.match(hook, /setError\(chatStreamErrorEventMessage\(state\.error\)\)/);
  // 質問を戻してよいと伝えるのは 4xx だけ（5xx はサーバーが処理を続けていることがある）
  assert.match(hook, /return outcome\.status >= 400 && outcome\.status < 500 \? 'rejected' : 'handled';/);
});

test('ストリーミングが受け付けられずに終わったら質問を入力欄に戻し、届いた後の終わり方では戻さない', async () => {
  for (const [result, switched, expectedInput, expectedPosts] of [
    ['rejected', false, '盤の据付の基準は？', 0],
    ['rejected', true, '', 0],
    ['handled', false, '', 0],
  ]) {
    let input = '';
    let posts = 0;
    const viewEpochRef = { current: 0 };
    const context = {
      Error, axios: { isAxiosError: axios.isAxiosError, post: async () => { posts += 1; return { data: {} }; }, get: async () => ({ data: {} }) },
      crypto: { randomUUID: () => 'synthetic-request' }, console: { error() {} }, document: { visibilityState: 'visible' },
      researchPollerRef: { current: { stopAll() {} } }, pendingResearchRequestRef: { current: null },
      setError() {}, setInput: (value) => { input = typeof value === 'function' ? value(input) : value; },
      setLoading() {}, setResearchJob() {}, setResearchRateLimited() {}, setResearchQuota() {}, setMessages() {},
      textareaRef: { current: null }, ragMode: 'normal', answerMode: 'normal', researchModeAvailable: true,
      loading: false, researchIsRunning: false, userId: 'synthetic-user', readOnlySession: false, isLoadingSessions: false,
      input: '盤の据付の基準は？', currentSession: 'synthetic-session', isLawMode: false,
      selectedCategories: [], selectedModel: '', researchSources: ['document'], researchQuota: null,
      RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token', handleAuthenticationError: () => false, resumeResearchJob: async () => {},
      viewEpochRef, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {}, detachStream() {},
      // 届いた順に出す処理（#250）が有効で、応答を待つ間に会話を切り替えることがある
      streamingAllowedFor: () => true, runStream: async () => { if (switched) viewEpochRef.current += 1; return result; },
      recovering: false, recoverTimedOut: () => false, issueRequestId: () => 'synthetic-request-id',
      chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, isChatQueryTooLong, effectiveChatFilters, initialResearchJob,
    };
    await import('../src/lib/research-sources.mjs').then((m) => Object.assign(context, m));
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    // 送信した時点で入力欄は空になる。戻すのは、受け付けられなかった時で、会話を切り替えていない時だけ
    assert.equal(input, expectedInput, `${result} switched=${switched}`);
    assert.equal(posts, expectedPosts, '同期ではやり直さない');
  }
});

test('29 秒の上限で切れて保存された回答を読み直す時は、エラーの文を出さず、質問も入力欄に戻さない', async () => {
  for (const [recovers, expectedInput, expectedErrors] of [
    [true, '', []],
    [false, '盤の据付の基準は？', [CHAT_SEND_ERROR_MESSAGES.timeout]],
  ]) {
    let input = '';
    const errors = [];
    const asked = [];
    const context = {
      Error, axios: { isAxiosError: axios.isAxiosError, post: async () => { throw httpError(504, { message: 'Endpoint request timed out' }); }, get: async () => ({ data: {} }) },
      crypto: { randomUUID: () => 'synthetic-request' }, console: { error() {} }, document: { visibilityState: 'visible' },
      researchPollerRef: { current: { stopAll() {} } }, pendingResearchRequestRef: { current: null },
      setError: (value) => { if (value) errors.push(value); }, setInput: (value) => { input = typeof value === 'function' ? value(input) : value; },
      setLoading() {}, setResearchJob() {}, setResearchRateLimited() {}, setResearchQuota() {}, setMessages() {},
      textareaRef: { current: null }, ragMode: 'normal', answerMode: 'normal', researchModeAvailable: true,
      loading: false, researchIsRunning: false, userId: 'synthetic-user', readOnlySession: false, isLoadingSessions: false,
      input: '盤の据付の基準は？', currentSession: 'synthetic-session', isLawMode: false,
      selectedCategories: [], selectedModel: '', researchSources: ['document'], researchQuota: null,
      RESEARCH_API_URL: 'https://research.invalid', API_URL: 'https://rag.invalid',
      getAuthToken: async () => 'synthetic-token', handleAuthenticationError: () => false, resumeResearchJob: async () => {},
      viewEpochRef: { current: 0 }, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {}, detachStream() {},
      streamingAllowedFor: () => false, runStream: async () => 'fallback',
      // 読み直し（#255）: 504 の時に、保存された回答を履歴から読み直す処理が始まったかを返す
      recovering: false, issueRequestId: () => 'synthetic-request-id',
      recoverTimedOut: (status, requestId) => { asked.push([status, requestId]); return recovers; },
      chatSendErrorMessage, CHAT_SEND_ERROR_MESSAGES, RESEARCH_SEND_ERROR_MESSAGES, isChatQueryTooLong, effectiveChatFilters, initialResearchJob,
    };
    await import('../src/lib/research-sources.mjs').then((m) => Object.assign(context, m));
    await compile(findVariable(chatAst, 'handleSendMessage'), context)();
    assert.deepEqual(asked, [[504, 'synthetic-request-id']]);
    assert.deepEqual(errors, expectedErrors, `recovers=${recovers}`);
    // 読み直している時は質問が届いているので戻さない（送り直すと回答と履歴が二重になる）
    assert.equal(input, expectedInput, `recovers=${recovers}`);
  }
});
