import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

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

function loadDocuments(fetchImpl) {
  const filename = new URL('../src/lib/documents.ts', import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const compiled = { exports: {} };
  const localRequire = (name) => {
    if (name === './auth-helpers') return { getIdToken: async () => 'synthetic-token', authHeaders: () => ({}) };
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
