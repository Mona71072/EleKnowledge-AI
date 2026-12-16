import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import axios from 'axios';
import { CHAT_PAGE_MESSAGES, RESEARCH_STATUS_MESSAGES, chatLoadErrorMessage } from '../src/lib/chat-page-messages.mjs';
import { PAGE_LOAD_FAILED_MESSAGE } from '../src/lib/signed-out-error.mjs';
import { NOT_FOUND_MESSAGE, NOT_FOUND_TITLE, UNEXPECTED_ERROR_MESSAGE, UNEXPECTED_ERROR_TITLE } from '../src/lib/page-fallback-text.mjs';

const require = createRequire(import.meta.url);

const FORBIDDEN_FRAGMENTS = [
  'Session not found', 'An unexpected error occurred', 'Network Error', 'Request failed', 'Failed to', 'Exception', 'http',
  'セッション', 'Unknown error',
];

function assertUserFacing(text) {
  assert.equal(typeof text, 'string');
  assert.ok(/[぀-ヿ]/u.test(text), `${text} must be Japanese`);
  for (const fragment of FORBIDDEN_FRAGMENTS) assert.ok(!text.includes(fragment), `${text} must not include ${fragment}`);
}

const httpError = (status, data) => Object.assign(new axios.AxiosError('failed'), { response: { status, data } });
const networkError = () => Object.assign(new axios.AxiosError('Network Error', 'ERR_NETWORK'), { request: {} });

test('会話の一覧・開く・削除の失敗: 状態コードやサーバーの英語を出さず、通信の失敗と 404 を分ける', () => {
  assert.equal(chatLoadErrorMessage('list', httpError(500, { message: 'An unexpected error occurred' })), CHAT_PAGE_MESSAGES.listFailed);
  assert.equal(chatLoadErrorMessage('list', networkError()), CHAT_PAGE_MESSAGES.listNetwork);
  assert.equal(chatLoadErrorMessage('open', httpError(404, { error: 'NotFound', message: 'Session not found' })), CHAT_PAGE_MESSAGES.openNotFound);
  assert.equal(chatLoadErrorMessage('open', httpError(500, {})), CHAT_PAGE_MESSAGES.openFailed);
  assert.equal(chatLoadErrorMessage('open', networkError()), CHAT_PAGE_MESSAGES.openNetwork);
  assert.equal(chatLoadErrorMessage('open', new TypeError('x')), CHAT_PAGE_MESSAGES.openFailed);
  assert.equal(chatLoadErrorMessage('delete', httpError(500, {})), CHAT_PAGE_MESSAGES.deleteFailed);
  assert.equal(chatLoadErrorMessage('delete', networkError()), CHAT_PAGE_MESSAGES.deleteNetwork);
  for (const text of [...Object.values(CHAT_PAGE_MESSAGES), ...Object.values(RESEARCH_STATUS_MESSAGES)]) assertUserFacing(text);
  assert.equal(chatLoadErrorMessage('delete', httpError(401, { message: 'Unauthorized' })), CHAT_PAGE_MESSAGES.deleteSignedOut);
  // 送る前にトークンを取れなかった時（getAuthToken が status: 401 の失敗を投げる）も同じ案内
  assert.equal(chatLoadErrorMessage('delete', Object.assign(new Error('Authentication required'), { status: 401 })), CHAT_PAGE_MESSAGES.deleteSignedOut);
  for (const key of ['listFailed', 'listNetwork', 'openFailed', 'openNetwork', 'openNotFound', 'deleteFailed', 'deleteNetwork', 'deleteSignedOut', 'noticesFailed', 'copyFailed']) {
    assert.match(CHAT_PAGE_MESSAGES[key], /ください。$/u, key);
  }
});

// --- チャット画面の関数を取り出して動かす（chat-auth-expiry.test.mjs と同じやり方） ---

const chatAst = ts.createSourceFile('page.tsx', readFileSync(new URL('../src/app/chat/page.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findVariable(name) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(chatAst) === name) found = node.initializer.getText(chatAst);
    ts.forEachChild(node, visit);
  }
  visit(chatAst);
  assert.ok(found, `${name} must exist`);
  return found;
}

function compile(expression, context) {
  const { outputText } = ts.transpileModule(`const actual = ${expression};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  });
  return vm.runInNewContext(`(() => { ${outputText}\nreturn actual; })()`, context);
}

function chatContext(overrides) {
  const events = { errors: [], toasts: [], loadFailed: [], sessions: [] };
  const context = {
    console: { error() {} }, window: { confirm: () => true },
    getAuthToken: async () => 'synthetic-token', handleAuthenticationError: () => false,
    errorState: '',
    setError: (value) => {
      context.errorState = typeof value === 'function' ? value(context.errorState) : value;
      if (context.errorState) events.errors.push(context.errorState);
    },
    setToast: (value) => events.toasts.push(value),
    setIsLoadingSessions() {}, setSessionsLoadFailed: (value) => events.loadFailed.push(value),
    setSessions: (value) => events.sessions.push(value),
    researchPollerRef: { current: { stopAll() {} } }, pendingResearchRequestRef: { current: null },
    setResearchJob() {}, setResearchRateLimited() {}, setMessages() {}, setStreamingMessages() {}, setStreamingMessageId() {},
    setCurrentSession() {}, setReadOnlySession() {}, resumeResearchJob: async () => {}, sortMessagesByTime: (items) => items, setLoading() {},
    ragMode: 'normal', CHAT_API_URL: 'https://chat.invalid', sessions: [], currentSession: null,
    navigator: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } },
    setCopiedMessageId() {}, setTimeout,
    CHAT_PAGE_MESSAGES, chatLoadErrorMessage, viewEpochRef: { current: 0 }, openSessionRef: { current: 0 }, openingSession: false, setOpeningSession() {},
    detachStream() {}, // 届いた順に出す処理の切り離し（#250）
    sessionLoadRef: { current: 0 }, // 会話の読み込みの通し番号（#255）
    sessionListLoadRef: { current: 0 }, sessionListModeRef: { current: 'normal' },
    ...overrides,
  };
  return { context, events };
}

test('チャット画面: 会話の一覧の失敗は固定の文を出し、左の一覧にも読み込めなかったと伝える（成功したら戻す）', async () => {
  const failing = chatContext({ axios: { get: async () => { throw httpError(500, { message: 'An unexpected error occurred' }); } } });
  await compile(findVariable('fetchSessions'), failing.context)('normal');
  assert.deepEqual(failing.events.errors, [CHAT_PAGE_MESSAGES.listFailed]);
  assert.deepEqual(failing.events.loadFailed, [true]);

  const ok = chatContext({ axios: { get: async () => ({ data: { sessions: [] } }) } });
  await compile(findVariable('fetchSessions'), ok.context)('normal');
  assert.deepEqual(ok.events.errors, []);
  assert.deepEqual(ok.events.loadFailed, [false]);
});

test('チャット画面: 会話を開く・削除の失敗は固定の文、削除の 401 はログイン画面へ送らずその場で案内する', async () => {
  const open = chatContext({ axios: { get: async () => { throw httpError(404, { error: 'NotFound', message: 'Session not found' }); } } });
  await compile(findVariable('fetchSessionMessages'), open.context)('synthetic-session', 'normal');
  assert.deepEqual(open.events.errors, [CHAT_PAGE_MESSAGES.openNotFound]);

  const del = chatContext({ axios: { delete: async () => { throw networkError(); } } });
  await compile(findVariable('handleDeleteSession'), del.context)('synthetic-session');
  assert.deepEqual(del.events.errors, [CHAT_PAGE_MESSAGES.deleteNetwork]);

  // 削除と評価の送信は、認証切れでログイン画面へ移る対象の外（docs/api/common.md）。401 でも移らず、次の手を案内する
  let handled = 0;
  const unauthorized = chatContext({
    axios: { delete: async () => { throw httpError(401, { message: 'Unauthorized' }); } },
    handleAuthenticationError: () => { handled += 1; return true; },
  });
  await compile(findVariable('handleDeleteSession'), unauthorized.context)('synthetic-session');
  assert.equal(handled, 0);
  assert.deepEqual(unauthorized.events.errors, [CHAT_PAGE_MESSAGES.deleteSignedOut]);

  // 確かめの文も「会話」の語にそろえる
  let asked = '';
  const confirmOnly = chatContext({ window: { confirm: (text) => { asked = text; return false; } }, axios: { delete: async () => assert.fail('must not delete') } });
  await compile(findVariable('handleDeleteSession'), confirmOnly.context)('synthetic-session');
  assert.equal(asked, CHAT_PAGE_MESSAGES.deleteConfirm);
});

test('チャット画面: コピーに失敗した時は黙らずに案内を出す', async () => {
  const { context, events } = chatContext({});
  await compile(findVariable('handleCopyMessage'), context)('m1', '回答');
  assert.deepEqual(JSON.parse(JSON.stringify(events.toasts)), [{ message: CHAT_PAGE_MESSAGES.copyFailed, variant: 'error' }]);
});

test('チャット画面: お知らせを読み込めなかった時は、帯の場所に知らせを出す（以前は何も出さなかった）', () => {
  const text = chatAst.getFullText();
  assert.match(text, /\.catch\(\(\) => \{ setNotices\(\[\]\); setNoticesFailed\(true\); \}\)/u);
  assert.match(text, /<NoticeBanner announcements=\{notices\} loadFailed=\{noticesFailed\} \/>/u);
  assert.match(text, /loadFailed=\{sessionsLoadFailed\}/u);
  // 状態コードや例外の文をつないだ文が残っていない
  assert.doesNotMatch(text, /セッション取得に失敗しました|メッセージ取得に失敗しました|セッション削除に失敗しました|指定されたセッションを開けませんでした/u);
});

// --- 部品の描画 ---

function loadTsx(path, mocks) {
  const filename = new URL(path, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: filename.pathname,
  });
  const compiled = { exports: {} };
  const localRequire = (name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith('@/lib/') && name.endsWith('.mjs')) return require(`../src/lib/${name.slice(6)}`);
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, compiled, compiled.exports);
  return compiled.exports;
}

const Link = ({ children, href, ...props }) => createElement('a', { href, ...props }, children);
const uiMocks = {
  'next/link': Link,
  '@/components/ui/Button': { Button: ({ children }) => createElement('button', { type: 'button' }, children) },
  '@/components/ui/ErrorMessage': { ErrorMessage: ({ message }) => createElement('p', { role: 'alert' }, message) },
};

test('お知らせの帯: 読み込めなかった時は知らせを出し、読み込めた時は今までどおり', () => {
  const { NoticeBanner } = loadTsx('../src/components/announcements/NoticeBanner.tsx', {
    'next/link': Link,
    '@/lib/announcements': { isMaintenanceActive: () => false, isNoticeActiveInChat: () => false, absoluteTime: () => '' },
  });
  const failed = renderToStaticMarkup(createElement(NoticeBanner, { announcements: [], loadFailed: true }));
  assert.ok(failed.includes(CHAT_PAGE_MESSAGES.noticesFailed));
  assert.match(failed, /aria-label="閉じる"/u);
  assert.equal(renderToStaticMarkup(createElement(NoticeBanner, { announcements: [] })), '');
});

test('会話の一覧（左の列）: 空の時は次の手を出し、読み込めなかった時は「まだ会話はありません」と取り違えない', () => {
  const { ChatSidebar } = loadTsx('../src/components/chat/ChatSidebar.tsx', {});
  const props = { answerFirst: true, open: false, onClose() {}, isLoadingSessions: false, sessions: [], currentSession: null, onNewSession() {}, onOpenSession() {}, onDeleteSession() {} };
  assert.ok(renderToStaticMarkup(createElement(ChatSidebar, props)).includes(CHAT_PAGE_MESSAGES.sessionsEmpty));
  const failed = renderToStaticMarkup(createElement(ChatSidebar, { ...props, loadFailed: true }));
  assert.ok(failed.includes(CHAT_PAGE_MESSAGES.sessionsUnavailable));
  assert.ok(!failed.includes(CHAT_PAGE_MESSAGES.sessionsEmpty));
});

test('じっくり調べるの欄: 確認できない・開始できない時は次の手を出す', () => {
  const { ChatResearchStatus } = loadTsx('../src/components/chat/ChatResearchStatus.tsx', {
    '@/components/ui/Tag': { Tag: ({ children }) => createElement('span', null, children) },
  });
  const base = { answerFirst: true, researchModeSetting: 'on', researchRateLimited: false, researchIsRunning: false, researchModeAvailable: true, answerMode: 'normal', researchQuota: null, onFallbackToNormal() {} };
  for (const [job, expected] of [
    [{ jobId: 'j', status: 'unavailable' }, RESEARCH_STATUS_MESSAGES.unavailable],
    [{ jobId: 'j', status: 'failed', error: { code: 'DispatchTimeout' } }, RESEARCH_STATUS_MESSAGES.dispatchTimeout],
    [{ jobId: 'j', status: 'failed' }, RESEARCH_STATUS_MESSAGES.failed],
  ]) {
    const html = renderToStaticMarkup(createElement(ChatResearchStatus, { ...base, researchJob: job }));
    assert.ok(html.includes(expected), job.status);
    assert.match(html, /通常モードで質問する/u);
  }
});

test('読み取り専用の会話: 送れない理由と、質問する時の手（新規チャット）を出す', () => {
  const source = readFileSync(new URL('../src/components/chat/ChatComposer.tsx', import.meta.url), 'utf8');
  assert.match(source, /CHAT_PAGE_MESSAGES\.readOnlyNotice/u);
  assert.match(source, /CHAT_PAGE_MESSAGES\.readOnlyPlaceholder/u);
  assert.match(CHAT_PAGE_MESSAGES.readOnlyNotice, /「新規チャット」から始めてください。$/u);
});

// --- 画面いっぱいの案内（404・想定外の失敗・管理画面の確認の失敗） ---

test('存在しない URL・想定外の失敗: Next.js の英語の画面の代わりに、日本語の文と戻り先を出す', () => {
  const PageLoadError = loadTsx('../src/components/ui/PageLoadError.tsx', uiMocks);
  const withPageLoadError = { '@/components/ui/PageLoadError': PageLoadError };
  const NotFound = loadTsx('../src/app/not-found.tsx', withPageLoadError).default;
  const notFound = renderToStaticMarkup(createElement(NotFound));
  assert.ok(notFound.includes(NOT_FOUND_TITLE) && notFound.includes(NOT_FOUND_MESSAGE));
  assert.match(notFound, /href="\/"/u);
  assert.doesNotMatch(notFound, /再読み込み/u);

  const ErrorPage = loadTsx('../src/app/error.tsx', withPageLoadError).default;
  const errorHtml = renderToStaticMarkup(createElement(ErrorPage, { error: Object.assign(new Error('Cannot read properties of undefined'), { digest: 'd1' }) }));
  assert.ok(errorHtml.includes(UNEXPECTED_ERROR_TITLE) && errorHtml.includes(UNEXPECTED_ERROR_MESSAGE));
  assert.match(errorHtml, /再読み込み/u);
  assert.doesNotMatch(errorHtml, /Cannot read properties/u);
  for (const text of [NOT_FOUND_MESSAGE, UNEXPECTED_ERROR_MESSAGE, NOT_FOUND_TITLE, UNEXPECTED_ERROR_TITLE]) assertUserFacing(text);
});

test('管理画面: ログインの状態を確かめられない時は、ログイン画面へ送らずに再読み込みの案内を出す', () => {
  const PageLoadError = loadTsx('../src/components/ui/PageLoadError.tsx', uiMocks);
  const Layout = loadTsx('../src/app/admin/layout.tsx', {
    ...uiMocks,
    'next/navigation': { usePathname: () => '/admin/dashboard', useRouter: () => ({ push() {}, replace() {} }) },
    'aws-amplify/auth': { signOut: async () => {} },
    '@/lib/auth-helpers': { getUserInfo: async () => null },
    '@/hooks/useAdminGate': { useAdminGate: () => 'error' },
    '@/components/admin/AdminViewToggle': { AdminViewToggle: () => null },
    '@/components/ui/Loading': { Loading: ({ text }) => createElement('p', null, text) },
    '@/components/ui/PageLoadError': PageLoadError,
  }).default;
  const html = renderToStaticMarkup(createElement(Layout, null, createElement('main', null, '管理の中身')));
  assert.ok(html.includes(PAGE_LOAD_FAILED_MESSAGE));
  assert.doesNotMatch(html, /管理の中身/u);

  // ガードは、通信の失敗（failed）を error にし、ログインが無い時（signedOut）だけログイン画面へ送る
  const gate = readFileSync(new URL('../src/hooks/useAdminGate.ts', import.meta.url), 'utf8');
  assert.match(gate, /if \(result\.status === 'failed'\) \{\s*setState\('error'\);/u);
  assert.match(gate, /if \(result\.status === 'signedOut'\) \{\s*router\.replace\('\/login'\);/u);
});
