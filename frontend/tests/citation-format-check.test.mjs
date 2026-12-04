import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAnswer, summarize } from '../scripts/citation-format-check.mjs';

const DOCS = [
  { documentName: 'GM-01-05-D.pdf', sourceUri: 's3://b/GM-01-05-D.pdf', pageNumber: 2 },
  { documentName: 'GM-01-05-D.pdf', sourceUri: 's3://b/GM-01-05-D.pdf', pageNumber: 5 },
  { documentName: 'TI-1404.pdf', sourceUri: 's3://b/TI-1404.pdf', pageNumber: 4 },
  { documentName: 'YA144A174_A.pdf', sourceUri: 's3://b/YA144A174_A.pdf' },
];
const answer = (content, extra = {}) => ({ responseType: 'pages', content, sourceDocuments: DOCS, pageCandidates: [], ...extra });

test('出典の印・ページつき・引いた資料の数を数える', () => {
  const result = checkAnswer(answer('書類を確認する（GM-01-05-D.pdf p.2）。看板も要る（GM-01-05-D.pdf p.5、TI-1404.pdf p.4）。図は YA144A174_A.pdf にある。'));
  assert.equal(result.documents, 3);
  assert.equal(result.citedDocuments, 3);
  assert.equal(result.marks, 4);
  assert.equal(result.marksWithPage, 3);
  assert.equal(result.noCitation, false);
  assert.deepEqual(result.unlinkedNames, []);
  assert.deepEqual(result.unknownPages, []);
  assert.equal(result.loosePages, 0);
});

test('返した資料に無いファイル名と、返した資料に無いページを見つける', () => {
  const result = checkAnswer(answer('根拠は（TI-9999.pdf p.1）と（GM-01-05-D.pdf p.77）。'));
  assert.deepEqual(result.unlinkedNames, ['TI-9999.pdf']);
  assert.deepEqual(result.unknownPages, ['GM-01-05-D.pdf p.77']);
  // 当たらなかった名前のページ表記は、印の外に残る
  assert.equal(result.loosePages, 1);
});

test('ページを持たない資料は、ページの判定をしない', () => {
  const result = checkAnswer(answer('図は（YA144A174_A.pdf p.3）にある。'));
  assert.deepEqual(result.unknownPages, []);
  assert.equal(result.marksWithPage, 1);
});

test('資料名が文の一部で残った数を数える', () => {
  const result = checkAnswer(answer('- TI-1404.pdf p.4：看板の一覧。\n- 書類は別にある（GM-01-05-D.pdf p.2）。'));
  assert.equal(result.marks, 2);
  assert.equal(result.namesKept, 1);
});

test('出典が 1 つも無い回答と、回答でない応答を区別する', () => {
  assert.equal(checkAnswer(answer('資料から分かることはありません。')).noCitation, true);
  const notFound = checkAnswer(answer('条件に合う資料が十分に見つかりませんでした。', { responseType: 'not_found', sourceDocuments: [] }));
  assert.equal(notFound.answered, false);
  assert.equal(notFound.noCitation, false);
});

test('まとめ: 出典なしの割合は、回答した件数に対して出す', () => {
  const summary = summarize([
    checkAnswer(answer('確認する（GM-01-05-D.pdf p.2）。')),
    checkAnswer(answer('出典のない回答。')),
    checkAnswer(answer('見つかりませんでした。', { responseType: 'not_found', sourceDocuments: [] })),
  ]);
  assert.equal(summary.answers, 3);
  assert.equal(summary.answered, 2);
  assert.equal(summary.notAnswered, 1);
  assert.equal(summary.noCitation, 1);
  assert.equal(summary.noCitationRate, 50);
  assert.equal(summary.marks, 1);
  assert.equal(summary.marksWithPageRate, 100);
});
