import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as safeExternalHrefModule from '../src/lib/safe-external-href.mjs';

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

function sourceOf(path) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  return ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

// --- 資料を開く（/doc）: 403 はログイン画面へ回さない ---

function loadDocuments(fetchImpl, tokenResult = { status: 'ok', token: 'synthetic-token' }) {
  const filename = new URL('../src/lib/documents.ts', import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const localRequire = (name) => {
    if (name === './auth-helpers') return { readIdToken: async () => tokenResult, authHeaders: () => ({}) };
    // URL の検証は本物を使う（#268。この試験が見るのは、開く時の失敗の扱い）
    if (name === './safe-external-href.mjs') return safeExternalHrefModule;
    throw new Error(`unexpected import ${name}`);
  };
  const processStub = { env: { NEXT_PUBLIC_RAG_API_URL: 'https://rag.invalid' } };
  new Function('require', 'module', 'exports', 'process', 'fetch', outputText)(localRequire, compiled, compiled.exports, processStub, fetchImpl);
  return compiled.exports;
}

test('資料を開く: 401 だけをログインの要求にし、403 は案内の文を持つ別の失敗にする', async () => {
  const respond = (status, body = {}) => async () => ({ status, ok: status < 400, json: async () => body });

  const unauthorized = loadDocuments(respond(401, { message: 'Unauthorized' }));
  await assert.rejects(unauthorized.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => err instanceof unauthorized.DocumentAuthRequiredError);

  const forbidden = loadDocuments(respond(403, { message: 'Forbidden' }));
  await assert.rejects(forbidden.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => {
    assert.ok(err instanceof forbidden.DocumentForbiddenError);
    assert.ok(!(err instanceof forbidden.DocumentAuthRequiredError));
    assert.equal(err.message, forbidden.DOCUMENT_FORBIDDEN_MESSAGE);
    assertUserFacing(err.message);
    return true;
  });

  // 応答が届かない時（許可された回線の外で、事前の確認の通信が拒まれた時など）は、例外の英語を出さない
  const unreachable = loadDocuments(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(unreachable.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => {
    assert.equal(err.message, unreachable.DOCUMENT_NETWORK_MESSAGE);
    assert.ok(!(err instanceof unreachable.DocumentAuthRequiredError));
    assert.ok(!err.message.includes('Failed to fetch'));
    assertUserFacing(err.message);
    return true;
  });

  const ok = loadDocuments(respond(200, { url: 'https://synthetic.invalid/doc.pdf' }));
  assert.equal(await ok.resolveDocumentUrl('s3://synthetic/key.pdf'), 'https://synthetic.invalid/doc.pdf');
});

test('資料を開く: 401・403 以外の失敗は、状態コードと error の名前で日本語の固定の文にし、サーバー・Gateway の文を出さない', async () => {
  const respond = (status, body) => async () => ({ status, ok: status < 400, json: async () => { if (body === undefined) throw new SyntaxError('Unexpected token'); return body; } });
  const cases = [
    [400, { error: 'InvalidDocumentUri', message: '参照できない文書です' }, 'invalidUri'],
    [429, { message: 'Too Many Requests' }, 'rateLimited'],
    [504, { message: 'Endpoint request timed out' }, 'timeout'],
    [502, { error: 'PresignFailed', message: '文書の取得に失敗しました' }, 'serverError'],
    [502, { message: 'Internal server error' }, 'serverError'],
    [500, undefined, 'serverError'],
    [400, { error: 'ValidationError', message: 'uri is required' }, 'unknown'],
    [404, undefined, 'unknown'],
  ];
  for (const [status, body, kind] of cases) {
    const docs = loadDocuments(respond(status, body));
    await assert.rejects(docs.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => {
      assert.equal(err.message, docs.DOCUMENT_ERROR_MESSAGES[kind], `${status} → ${kind}`);
      assert.ok(!(err instanceof docs.DocumentAuthRequiredError));
      return true;
    });
  }
  // 200 でも URL が無い・本文が壊れている時は、英語の例外を出さずにサーバーの問題として案内する
  for (const body of [{}, undefined, { url: 42 }]) {
    const docs = loadDocuments(respond(200, body));
    await assert.rejects(docs.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => err.message === docs.DOCUMENT_ERROR_MESSAGES.serverError);
  }
  const docs = loadDocuments(respond(200, {}));
  for (const text of Object.values(docs.DOCUMENT_ERROR_MESSAGES)) assertUserFacing(text);
});

test('資料を開く: ログインの状態を確かめる通信が失敗した時はログイン画面へ送らず、ログインが無い時だけ送る', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return { status: 200, ok: true, json: async () => ({ url: 'https://synthetic.invalid/doc.pdf' }) }; };
  const failed = loadDocuments(fetchImpl, { status: 'failed' });
  await assert.rejects(failed.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => {
    assert.equal(err.message, failed.DOCUMENT_NETWORK_MESSAGE);
    assert.ok(!(err instanceof failed.DocumentAuthRequiredError));
    return true;
  });
  const signedOut = loadDocuments(fetchImpl, { status: 'signedOut' });
  await assert.rejects(signedOut.resolveDocumentUrl('s3://synthetic/key.pdf'), (err) => err instanceof signedOut.DocumentAuthRequiredError);
  assert.equal(fetched, 0);
});

test('資料を開く: ログイン画面へ送るのは DocumentAuthRequiredError の分岐だけで、403 は画面の中の案内になる', () => {
  const ast = sourceOf('../src/app/doc/page.tsx');
  const loginCalls = [];
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'buildLoginPath') {
      let parent = node.parent;
      while (parent && !ts.isIfStatement(parent)) parent = parent.parent;
      loginCalls.push(parent?.expression.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.deepEqual(loginCalls, ['err instanceof DocumentAuthRequiredError']);
  // 403 は Error の message（固定の日本語）を、既存の「文書を開けませんでした」＋「チャットに戻る」の表示に出す
  assert.match(ast.getFullText(), /setError\(err instanceof Error \? err\.message/u);
});

test('資料を開く画面: 資料が指定されていない時は固定の文を出し、開き直しても変わらない失敗では「もう一度開く」を出さない', () => {
  const ast = sourceOf('../src/app/doc/page.tsx');
  const text = ast.getFullText();
  assert.match(text, /setError\(DOCUMENT_ERROR_MESSAGES\.missingUri\)/u);
  assert.match(text, /もう一度開く/u);
  assert.match(text, /DOCUMENT_ERROR_MESSAGES\.missingUri, DOCUMENT_ERROR_MESSAGES\.invalidUri, DOCUMENT_ERROR_MESSAGES\.config\][^)]*\)\.includes\(error\)/u);
});
