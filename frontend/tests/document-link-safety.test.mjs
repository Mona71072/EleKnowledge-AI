import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);

// 資料のリンク（documentHref）の実物を動かす。認証の境界（auth-helpers）だけを差し替える。
function loadDocuments() {
  const filename = new URL('../src/lib/documents.ts', import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: filename.pathname,
  });
  const compiledModule = { exports: {} };
  const localRequire = (name) => {
    if (name === './auth-helpers') return { getIdToken: async () => 'test-token', authHeaders: () => ({}) };
    if (name === './safe-external-href.mjs') return require('../src/lib/safe-external-href.mjs');
    return require(name);
  };
  new Function('require', 'module', 'exports', outputText)(localRequire, compiledModule, compiledModule.exports);
  return compiledModule.exports;
}

const { documentHref, documentHrefWithPage } = loadDocuments();

test('s3:// の資料は、中継ページ /doc のリンクになる', () => {
  assert.equal(documentHref('s3://bucket/docs/a b.pdf'), '/doc?uri=s3%3A%2F%2Fbucket%2Fdocs%2Fa%20b.pdf');
  assert.equal(
    documentHref('s3://bucket/a.pdf', { sessionId: 's1', messageId: 'm1' }),
    '/doc?uri=s3%3A%2F%2Fbucket%2Fa.pdf&s=s1&m=m1',
  );
});

test('旧データの S3 の https（署名付き URL を含む）は、s3:// に戻して /doc のリンクになる', () => {
  assert.equal(
    documentHref('https://bucket.s3.ap-northeast-1.amazonaws.com/docs/a.pdf?X-Amz-Expires=300&X-Amz-Signature=abc'),
    '/doc?uri=s3%3A%2F%2Fbucket%2Fdocs%2Fa.pdf',
  );
  assert.equal(
    documentHref('https://s3.ap-northeast-1.amazonaws.com/bucket/docs/a.pdf'),
    '/doc?uri=s3%3A%2F%2Fbucket%2Fdocs%2Fa.pdf',
  );
});

test('S3 と判定できない http / https の URL は、今までどおりそのまま開く', () => {
  const egov = 'https://laws.e-gov.go.jp/law/347M50002000032';
  assert.equal(documentHref(egov), egov);
  assert.equal(documentHref('http://example.com/a.pdf'), 'http://example.com/a.pdf');
  // 2026-08-26 の決定: S3 の URL の判定の途中で失敗した https（パーセントエンコードが壊れた旧 URL）も開かせる
  const brokenEncoding = 'https://bucket.s3.ap-northeast-1.amazonaws.com/docs/%E0%A4%A.pdf';
  assert.equal(documentHref(brokenEncoding), brokenEncoding);
});

test('http / https 以外と、URL として読めない文字列は、リンクにしない', () => {
  for (const raw of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///c:/a.pdf',
    '/doc?uri=x',
    'a.pdf',
    'https://',
  ]) {
    assert.equal(documentHref(raw), undefined, raw);
    assert.equal(documentHrefWithPage(raw, 3), undefined, raw);
  }
  for (const empty of [undefined, null, '']) assert.equal(documentHref(empty), undefined);
});

test('ページの指定は、リンクにできる時だけ付く', () => {
  assert.equal(documentHrefWithPage('s3://bucket/a.pdf', 5), '/doc?uri=s3%3A%2F%2Fbucket%2Fa.pdf#page=5');
  assert.equal(documentHrefWithPage('s3://bucket/a.pdf'), '/doc?uri=s3%3A%2F%2Fbucket%2Fa.pdf');
  assert.equal(documentHrefWithPage('javascript:alert(1)', 5), undefined);
});
