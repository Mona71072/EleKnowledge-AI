import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { isSignedOutError, PAGE_LOAD_FAILED_MESSAGE, readAuthSession, SIGNED_OUT_ERROR_NAMES } from '../src/lib/signed-out-error.mjs';
import { buildLoginPath } from '../src/lib/login-redirect.mjs';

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

// --- 開いた時の失敗の見分け ---

test('開いた時の失敗: ログインの問題の名前だけを「ログインし直す」に分け、通信の失敗や分からない失敗は分けない', () => {
  for (const name of SIGNED_OUT_ERROR_NAMES) assert.equal(isSignedOutError(Object.assign(new Error('x'), { name })), true, name);
  assert.ok(SIGNED_OUT_ERROR_NAMES.includes('UserUnAuthenticatedException'));
  for (const err of [
    Object.assign(new Error('x'), { name: 'NetworkError' }),
    Object.assign(new Error('x'), { name: 'AuthUserPoolException' }),
    Object.assign(new Error('x'), { name: 'TooManyRequestsException' }),
    new TypeError('Failed to fetch'), undefined, null, 'UserUnAuthenticatedException', {},
  ]) assert.equal(isSignedOutError(err), false, String(err?.name ?? err));
  assertUserFacing(PAGE_LOAD_FAILED_MESSAGE);
});

test('ログインの状態の読み取り: ログインの問題だけを signedOut にし、通信の失敗などは failed にする（ログイン画面へ送らない）', async () => {
  const session = { tokens: {} };
  assert.deepEqual(await readAuthSession(async () => session), { status: 'ok', session });
  for (const name of SIGNED_OUT_ERROR_NAMES) {
    assert.deepEqual(await readAuthSession(async () => { throw Object.assign(new Error('x'), { name }); }), { status: 'signedOut' }, name);
  }
  for (const err of [Object.assign(new Error('x'), { name: 'NetworkError' }), new TypeError('Failed to fetch'), 'boom']) {
    assert.deepEqual(await readAuthSession(async () => { throw err; }), { status: 'failed' });
  }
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
const homeAst = sourceOf('../src/app/page.tsx');

function pageEvents() {
  return { pushes: [], errors: [], loadErrors: [], loadingSessions: [], sessionsLoadFailed: [] };
}

test('チャット画面を開いた時: ログインの問題だけログイン画面へ送り、通信の失敗はその場で案内する', async () => {
  for (const [name, redirected] of [['UserUnAuthenticatedException', true], ['NotAuthorizedException', true], ['NetworkError', false], ['Error', false]]) {
    const events = pageEvents();
    const context = {
      console: { error() {}, warn() {} },
      process: { env: { NODE_ENV: 'production' } },
      window: { location: { search: '' } },
      resolveInitialChatMode: () => 'normal', setRagMode() {}, setUserId() {}, setSessions() {},
      sessionListLoadRef: { current: 0 }, sessionListModeRef: { current: 'normal' },
      fetchSessions: async () => {},
      getCurrentUser: async () => { throw Object.assign(new Error('synthetic'), { name }); },
      router: { push: (path) => events.pushes.push(path) },
      setIsLoadingSessions: (value) => events.loadingSessions.push(value),
      setError: (value) => events.errors.push(value),
      setSessionsLoadFailed: (value) => events.sessionsLoadFailed.push(value),
      isSignedOutError, buildLoginPath, PAGE_LOAD_FAILED_MESSAGE,
    };
    await compile(findVariable(chatAst, 'initializeChat'), context)();
    if (redirected) {
      assert.deepEqual(events.pushes, ['/login'], name);
      assert.deepEqual(events.errors, [], name);
    } else {
      assert.deepEqual(events.pushes, [], name);
      assert.deepEqual(events.errors, [PAGE_LOAD_FAILED_MESSAGE], name);
      assert.deepEqual(events.loadingSessions, [false], name);
      // 左の会話の一覧も「まだ会話はありません」ではなく、読み込めなかったと出す
      assert.deepEqual(events.sessionsLoadFailed, [true], name);
    }
  }
});

test('ホームを開いた時: ログインの問題だけログイン画面へ送り、通信の失敗は再読み込みの案内を出す', async () => {
  for (const [failAt, name, redirected] of [
    ['user', 'UserUnAuthenticatedException', true],
    ['attributes', 'NotAuthorizedException', true],
    ['user', 'NetworkError', false],
    ['attributes', 'NetworkError', false],
  ]) {
    const events = pageEvents();
    const fail = async () => { throw Object.assign(new Error('synthetic'), { name }); };
    const context = {
      process: { env: { NODE_ENV: 'production' } },
      setIsDevBypass() {}, setUserAttributes() {}, setLoading() {},
      getCurrentUser: failAt === 'user' ? fail : async () => ({ userId: 'synthetic' }),
      fetchUserAttributes: failAt === 'attributes' ? fail : async () => ({}),
      router: { push: (path) => events.pushes.push(path) },
      setLoadError: (value) => events.loadErrors.push(value),
      isSignedOutError, buildLoginPath, PAGE_LOAD_FAILED_MESSAGE,
    };
    await compile(findVariable(homeAst, 'checkUser'), context)();
    assert.deepEqual(events.pushes, redirected ? ['/login'] : [], `${failAt} ${name}`);
    assert.deepEqual(events.loadErrors, redirected ? [] : [PAGE_LOAD_FAILED_MESSAGE], `${failAt} ${name}`);
  }
});
