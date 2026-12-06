import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { citationCardAlign, citationCardParts } from '../src/lib/citation-card.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('印の title を資料名とページに分ける', () => {
  assert.deepEqual(citationCardParts('SAMPLE-01.pdf p.12'), { name: 'SAMPLE-01.pdf', page: 12 });
  assert.deepEqual(citationCardParts('昇スエ-03-04-001-01 01.pdf p.5'), { name: '昇スエ-03-04-001-01 01.pdf', page: 5 });
  assert.deepEqual(citationCardParts('SAMPLE-01.pdf'), { name: 'SAMPLE-01.pdf', page: null });
  // 名前の途中の「p.」はページにしない
  assert.deepEqual(citationCardParts('app.3 の手順書'), { name: 'app.3 の手順書', page: null });
  assert.deepEqual(citationCardParts(undefined), { name: '', page: null });
});

test('カードは、回答の端に近い印では端にそろえる', () => {
  assert.equal(citationCardAlign(500, 100, 900), 'center');
  assert.equal(citationCardAlign(150, 100, 900), 'left');
  assert.equal(citationCardAlign(850, 100, 900), 'right');
  // 大きなモニター（文字の基準が 2.5 倍）では、端までの余裕も 2.5 倍で見る
  assert.equal(citationCardAlign(400, 100, 3000), 'center');
  assert.equal(citationCardAlign(400, 100, 3000, 2.5), 'left');
  assert.equal(citationCardAlign(2700, 100, 3000, 2.5), 'right');
  // 文字を大きくしている時に、枠が狭くて両方の端に近いなら、近いほうの端にそろえる
  assert.equal(citationCardAlign(240, 52, 323, 1.5), 'right');
  assert.equal(citationCardAlign(100, 52, 323, 1.5), 'left');
  // 倍率が 1 の時は、今までどおり（左を先に見る）
  assert.equal(citationCardAlign(240, 52, 323), 'right');
  assert.equal(citationCardAlign(150, 52, 250), 'left');
  // 両方の端に近く、右のほうが近い時: 倍率 1 は今までどおり左、文字を大きくしている時は右
  assert.equal(citationCardAlign(180, 52, 280, 1), 'left');
  assert.equal(citationCardAlign(180, 52, 280, 1.5), 'right');
  // 幅が狭い（スマートフォン）ときは左にそろえる
  assert.equal(citationCardAlign(150, 40, 350), 'left');
  assert.equal(citationCardAlign(Number.NaN, 0, 100), 'center');
});

test('本文の番号の印は、カードつきの部品で出す（番号だけのリンクのとき）', () => {
  const markdown = read('../src/components/chat/ChatMarkdown.tsx');
  assert.match(markdown, /<CitationMark href=\{href\} label=\{label\} title=\{title\} \/>/u);
  const mark = read('../src/components/chat/CitationMark.tsx');
  // 読み上げ用の名前は印に付け、カードは読み上げから外す（同じ内容を二度読ませない）
  assert.ok(mark.includes('aria-label={`資料 ${label}（${title}）を開く`}'));
  assert.ok(mark.includes('aria-hidden'));
  // 触れたとき・キーボードで選んだときに出す。カードは押せない（押す先は印）
  assert.ok(mark.includes('group-hover/cite:block group-focus-within/cite:block'));
  assert.ok(mark.includes('pointer-events-none'));
  // 基準の色だけで組む
  assert.equal(/(blue|violet|indigo|gray|amber)-\d/u.test(mark), false);
});
