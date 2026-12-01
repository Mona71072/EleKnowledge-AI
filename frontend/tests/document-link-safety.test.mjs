import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { safeExternalHref } from '../src/lib/safe-external-href.mjs';

// 資料のリンク（documentHref）は、s3:// と S3 の https を中継ページ /doc へ流し、
// それ以外の sourceUri は http / https の時だけリンクにする。
// 手元の Windows では改行が CRLF になるので、LF にそろえてから読む
const source = readFileSync(new URL('../src/lib/documents.ts', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const start = source.indexOf('export function documentHref(');
const body = source.slice(start, source.indexOf('\n}\n', start));

test('documentHref never returns the raw sourceUri as a link', () => {
  assert.ok(start >= 0, 'documentHref が見つからない');
  assert.doesNotMatch(body, /return\s+sourceUri\s*;/u, '生の sourceUri を返している');
  assert.match(body, /return\s+safeExternalHref\(sourceUri\)\s*;/u);
});

test('documentHref returns only /doc links or validated links', () => {
  const returns = [...body.matchAll(/return\s+([^;]+);/gu)].map((match) => match[1].trim());
  assert.ok(returns.length > 0);
  for (const value of returns) {
    assert.ok(
      value === 'undefined' || value.startsWith('`/doc?uri=') || value === 'safeExternalHref(sourceUri)',
      `想定していない戻り値: ${value}`,
    );
  }
});

test('the validation used for other sourceUri values drops script-like and relative links', () => {
  assert.equal(safeExternalHref('https://laws.e-gov.go.jp/law/347M50002000032'), 'https://laws.e-gov.go.jp/law/347M50002000032');
  assert.equal(safeExternalHref('http://example.com/a.pdf'), 'http://example.com/a.pdf');
  // 2026-08-26 の決定: S3 の URL と判定しきれない https（パーセントエンコードが壊れた旧 URL など）は、今までどおり開かせる
  const brokenEncoding = 'https://bucket.s3.ap-northeast-1.amazonaws.com/docs/%E0%A4%A.pdf';
  assert.equal(safeExternalHref(brokenEncoding), brokenEncoding);
  for (const raw of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///c:/a.pdf', '/doc?uri=x', 'a.pdf', '']) {
    assert.equal(safeExternalHref(raw), undefined, raw);
  }
});
