import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { orderDocsByCitation } from '../src/lib/answer-evidence.mjs';
import { numberCitedNames } from '../src/lib/citation-links.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('参考資料は、本文で引いた資料を番号順に先頭へ、引いていない資料をもとの順で後ろへ並べる', () => {
  const docs = [
    { sourceUri: 's3://b/a.pdf', pages: [2] },
    { sourceUri: 's3://b/b.pdf' },
    { sourceUri: 's3://b/c.pdf', pages: [9, 4] },
    { sourceUri: 's3://b/d.pdf' },
  ];
  const cited = [
    { key: 's3://b/c.pdf', number: 1, pages: [4] },
    { key: 's3://b/a.pdf', number: 2, pages: [] },
  ];
  const ordered = orderDocsByCitation(docs, (doc) => doc.sourceUri, cited);
  assert.deepEqual(ordered.map((doc) => [doc.sourceUri, doc.citeNumber]), [
    ['s3://b/c.pdf', 1],
    ['s3://b/a.pdf', 2],
    ['s3://b/b.pdf', undefined],
    ['s3://b/d.pdf', undefined],
  ]);
  // ページは、本文に書かれたページが先、検索で当たったページが後（重複なし）
  assert.deepEqual(ordered[0].pages, [4, 9]);
  assert.deepEqual(ordered[1].pages, [2]);
});

test('本文で何も引いていなければ、並びも中身も変えない', () => {
  const docs = [{ sourceUri: 's3://b/a.pdf' }, { sourceUri: 's3://b/b.pdf' }];
  assert.equal(orderDocsByCitation(docs, (doc) => doc.sourceUri, []), docs);
  assert.equal(orderDocsByCitation(docs, (doc) => doc.sourceUri, undefined), docs);
});

test('本文の番号と、参考資料の行の番号が同じ資料を指す', () => {
  const docs = [
    { documentName: 'GM-01-05-D.pdf', sourceUri: 's3://b/GM-01-05-D.pdf' },
    { documentName: 'TI-1404.pdf', sourceUri: 's3://b/TI-1404.pdf' },
    { documentName: 'Q-1.pdf', sourceUri: 's3://b/Q-1.pdf' },
  ];
  const targets = docs.map((doc) => ({ names: [doc.documentName], href: `/doc?${doc.documentName}`, pageHref: (page) => `/doc?${doc.documentName}&p=${page}` }));
  const { markdown, cited } = numberCitedNames('看板が要る（TI-1404.pdf p.4）。書類は（GM-01-05-D.pdf p.2、TI-1404.pdf p.9）。', targets);
  const ordered = orderDocsByCitation(
    docs,
    (doc) => doc.sourceUri,
    cited.map((entry) => ({ key: docs[entry.targetIndex].sourceUri, number: entry.number, pages: entry.pages })),
  );
  assert.deepEqual(ordered.map((doc) => [doc.citeNumber, doc.documentName, doc.pages]), [
    [1, 'TI-1404.pdf', [4, 9]],
    [2, 'GM-01-05-D.pdf', [2]],
    [undefined, 'Q-1.pdf', undefined],
  ]);
  assert.match(markdown, /看板が要る\[1\]\(<\/doc\?TI-1404\.pdf&p=4> "TI-1404\.pdf p\.4"\)。/);
});

test('画面は、オンのときだけ本文を番号の印にし、番号は全文で数える', () => {
  const bubble = read('../src/components/chat/ChatMessageBubble.tsx');
  const markdown = read('../src/components/chat/ChatMarkdown.tsx');
  const list = read('../src/components/chat/SourceDocumentList.tsx');
  const mark = read('../src/components/chat/CitationMark.tsx');
  // オフは資料名のリンクのまま
  assert.match(bubble, /answerFirst\s*\? numberCitedNames\([\s\S]{0,260}\)\.markdown\s*: linkCitedNames\(/);
  // 番号は message.content（全文）で数える。表示途中の文字では数えない
  assert.match(bubble, /numberCitedNames\(displayMarkdown\(message\.content \|\| ''\), citationTargets\)\.cited/);
  assert.ok(bubble.includes('orderDocsByCitation(uniqueDocs, docKey, citedByNumber)'));
  // 本文の印は title（資料名とページ）と読み上げ用の名前を持つ
  assert.ok(mark.includes('aria-label={`資料 ${label}（${title}）を開く`}'));
  assert.ok(markdown.includes('<CitationMark href={href} label={label} title={title} />'));
  // 番号つきの資料は畳まない
  assert.ok(list.includes('const primaryCount = citedCount > 0 ? citedCount : PRIMARY_COUNT;'));
  // 印と行の番号は基準の色だけで組む
  for (const source of [mark.slice(mark.indexOf('export const CITATION_MARK_CLASS')), list.slice(list.indexOf('CITATION_NUMBER_CLASS'), list.indexOf('const DocIcon'))]) {
    assert.equal(/(blue|violet|indigo|gray|amber)-\d/.test(source.split('\n').slice(0, 3).join('\n')), false);
  }
});
