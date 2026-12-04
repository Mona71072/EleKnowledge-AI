import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  buildLoginPath,
  LOGIN_EXPIRED_NOTICE,
  LOGIN_REASON_EXPIRED,
  parseLoginReason,
} from '../src/lib/login-redirect.mjs';

const require = createRequire(import.meta.url);
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));

test('理由の判定: 決めた値だけを通し、それ以外は無視する', () => {
  assert.equal(LOGIN_REASON_EXPIRED, 'expired');
  assert.equal(parseLoginReason('expired'), 'expired');
  for (const raw of [null, undefined, '', 'EXPIRED', 'expired ', ' expired', 'logout', 'expired&x=1', '<script>', '%65xpired']) {
    assert.equal(parseLoginReason(raw), null, `${String(raw)} must be ignored`);
  }
});

test('理由の判定: 値の一覧は、ちょうど 1 つの時だけ通す（並び順で結果を変えない）', () => {
  assert.equal(parseLoginReason(['expired']), 'expired');
  for (const raw of [[], ['expired', 'logout'], ['logout', 'expired'], ['expired', 'expired'], ['logout']]) {
    assert.equal(parseLoginReason(raw), null, `${JSON.stringify(raw)} must be ignored`);
  }
});

test('組み立て: 認証切れは next と理由を両方付け、ログイン画面で読み戻せる', () => {
  const path = buildLoginPath('/chat', LOGIN_REASON_EXPIRED);
  assert.equal(path, '/login?next=%2Fchat&reason=expired');
  const params = new URL(path, 'https://example.invalid').searchParams;
  assert.equal(params.get('next'), '/chat');
  assert.equal(parseLoginReason(params.get('reason')), 'expired');
});

test('組み立て: クエリや # を含む next でも理由と混ざらない', () => {
  const back = '/doc?uri=s3%3A%2F%2Fbucket%2Fa.pdf&s=s1&m=m1&reason=x#page=3';
  const path = buildLoginPath(back, LOGIN_REASON_EXPIRED);
  const params = new URL(path, 'https://example.invalid').searchParams;
  assert.equal(params.get('next'), back);
  assert.deepEqual(params.getAll('reason'), ['expired']);
  assert.equal(new URL(path, 'https://example.invalid').hash, '');
});

test('組み立て: 理由なし・不正な理由は付けず、従来の next だけの形になる', () => {
  assert.equal(buildLoginPath('/chat'), '/login?next=%2Fchat');
  assert.equal(buildLoginPath('/chat', 'logout'), '/login?next=%2Fchat');
  assert.equal(buildLoginPath('/chat', null), '/login?next=%2Fchat');
  const back = '/doc?uri=s3%3A%2F%2Fbucket%2Fa.pdf#page=3';
  assert.equal(buildLoginPath(back), `/login?next=${encodeURIComponent(back)}`);
});

test('組み立て: 外へ飛ぶ next やホームは付けない', () => {
  for (const next of ['https://evil.com/', '//evil.com', '/\\evil.com', '', null, undefined, '/']) {
    assert.equal(buildLoginPath(next), '/login');
    assert.equal(buildLoginPath(next, LOGIN_REASON_EXPIRED), '/login?reason=expired');
  }
});

// --- 構文木: ログイン画面への URL を各画面で手書きしていないこと ---

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|mjs)$/u.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

function parse(path) {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

function visitAll(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => visitAll(child, fn));
}

test('ログイン画面へ next や理由を付けて移る URL は login-redirect の関数だけが組み立てる', () => {
  const offenders = [];
  for (const path of sourceFiles(SRC_DIR)) {
    if (path.endsWith(join('lib', 'login-redirect.mjs'))) continue;
    const ast = parse(path);
    visitAll(ast, (node) => {
      const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) ? node.text : null;
      if (text && /^\/login\?/u.test(text)) offenders.push(`${path}: ${node.getText(ast)}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('チャットの認証切れ（401・トークンなし）は理由つきの URL へ移る', () => {
  const path = join(SRC_DIR, 'app', 'chat', 'page.tsx');
  const ast = parse(path);
  let handler;
  visitAll(ast, (node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'handleAuthenticationError') handler = node;
  });
  assert.ok(handler, 'handleAuthenticationError must exist');
  const redirects = [];
  visitAll(handler, (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'router.replace') redirects.push(node.arguments[0]);
  });
  assert.equal(redirects.length, 1);
  const [arg] = redirects;
  assert.ok(ts.isCallExpression(arg) && arg.expression.getText(ast) === 'buildLoginPath', 'must use buildLoginPath');
  assert.deepEqual(arg.arguments.map((a) => a.getText(ast)), ["'/chat'", 'LOGIN_REASON_EXPIRED']);
});

// --- ログイン画面: 理由がある時だけ案内を出す ---

function loadTsx(path, mocks) {
  const filename = typeof path === 'string' ? new URL(path, import.meta.url) : path;
  const source = readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: filename.pathname,
  });
  const compiledModule = { exports: {} };
  const localRequire = (name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name === '@/lib/utils') return loadTsx('../src/lib/utils.ts', mocks);
    if (name.startsWith('@/components/ui/')) return loadTsx(`../src/components/ui/${name.slice(16)}.tsx`, mocks);
    if (name.startsWith('@/lib/') && name.endsWith('.mjs')) return require(`../src/lib/${name.slice(6)}`);
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}

function renderLogin(query) {
  const mocks = {
    'next/navigation': {
      useRouter: () => ({ push() {}, replace() {} }),
      useSearchParams: () => new URLSearchParams(query),
    },
    'aws-amplify/auth': { signIn: async () => {}, signOut: async () => {} },
    'next/link': { __esModule: true, default: ({ children, href, ...props }) => createElement('a', { href, ...props }, children) },
  };
  const { default: LoginPage } = loadTsx('../src/app/login/page.tsx', mocks);
  return renderToStaticMarkup(createElement(LoginPage));
}

test('ログイン画面: reason=expired の時だけ指定の文面を status として出す', () => {
  assert.equal(LOGIN_EXPIRED_NOTICE, 'ログインの有効期限が切れました。再度ログインしてください。');
  const html = renderLogin('next=%2Fchat&reason=expired');
  assert.ok(html.includes(LOGIN_EXPIRED_NOTICE));
  assert.match(html, /role="status"[^>]*data-testid="login-expired-notice"|data-testid="login-expired-notice"[^>]*role="status"/u);
  assert.match(html, /<form/);
});

test('ログイン画面: 初回・next だけ・不正な理由では案内を出さず、URL の値も画面に出さない', () => {
  for (const query of ['', 'next=%2Fchat', 'reason=logout', 'next=%2Fchat&reason=%3Cb%3Ex%3C%2Fb%3E', 'reason=EXPIRED', 'reason=expired&reason=logout', 'reason=logout&reason=expired']) {
    const html = renderLogin(query);
    assert.ok(!html.includes(LOGIN_EXPIRED_NOTICE), `${query} must not show the notice`);
    assert.ok(!html.includes('login-expired-notice'));
    assert.ok(!html.includes('logout') && !html.includes('&lt;b&gt;') && !html.includes('EXPIRED'));
    assert.match(html, /<form/);
  }
});
