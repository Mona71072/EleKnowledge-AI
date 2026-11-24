import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatResearchAnswer } from '../src/lib/research-answer-format.mjs';
import { numberCitedNames } from '../src/lib/citation-links.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

// research_worker.py が組み立てる本文と同じ形（資料名は架空）
const ANSWER = [
  '※機種未指定のため、候補を含みます。',
  '',
  '[じっくり調査] 検索 5 回・根拠 20 件・所要 56 秒',
  '',
  '■結論の候補',
  '- 溶接の項に基準がある。（SAMPLE-01.pdf p.1）',
  '  > 『本項では、外観評価基準について述べる。』',
  '',
  '■観点ごとの事実',
  '▼技術資料（機種A）',
  '- 機種A: 表がある。（SAMPLE-02.pdf p.341 / SAMPLE-02.pdf p.340 / SAMPLE-02.pdf p.357）',
  '  > 『溶接脚長 溶接長さ』',
  '▼技術資料（機種B）',
  '- 機種B: 個別の表がある。（SAMPLE-03.pdf p.16 / SAMPLE-04.pdf p.14）',
  '',
  '■根拠資料',
  '- SAMPLE-03.pdf p.16',
  '- SAMPLE-01.pdf p.1（共通資料）',
  '- ほかに 1 件の資料を検索で確認しました（回答には使っていません）。',
].join('\n');

test('「■」は見出し、「▼」は太字の小見出しになり、前後が空行で区切られる', () => {
  const lines = formatResearchAnswer(ANSWER).split('\n');
  const at = (text) => lines.indexOf(text);
  assert.ok(at('### 結論の候補') > 0);
  assert.equal(lines[at('### 観点ごとの事実') + 1], '');
  assert.equal(lines[at('**技術資料（機種A）**') - 1], '');
  assert.equal(lines[at('**技術資料（機種A）**') + 1], '');
  // 引用（>）の直後の小見出しが、引用の続きに取り込まれない（間に空行がある）
  const second = at('**技術資料（機種B）**');
  assert.equal(lines[second - 1], '');
  assert.match(lines[second - 2], /^ {2}> /u);
  assert.equal(lines.some((line) => line.startsWith('■') || line.startsWith('▼')), false);
  // 空行が続かない
  assert.equal(/\n\n\n/u.test(lines.join('\n')), false);
});

test('一覧を省かないときは「根拠資料」の行をそのまま残す', () => {
  const text = formatResearchAnswer(ANSWER);
  assert.match(text, /### 根拠資料\n\n- SAMPLE-03\.pdf p\.16\n- SAMPLE-01\.pdf p\.1（共通資料）/u);
});

test('一覧を省くときは資料の行と見出しを消し、件数の注記だけを文として残す', () => {
  const text = formatResearchAnswer(ANSWER, { omitSourceList: true });
  assert.equal(text.includes('根拠資料'), false);
  assert.equal(text.includes('- SAMPLE-03.pdf p.16'), false);
  assert.equal(text.includes('（共通資料）'), false);
  assert.ok(text.endsWith('ほかに 1 件の資料を検索で確認しました（回答には使っていません）。'));
  // 主張の行の出典は残る
  assert.ok(text.includes('（SAMPLE-03.pdf p.16 / SAMPLE-04.pdf p.14）'));
});

test('裏付けに使えなかった資料の一覧と、見つからなかった旨は省かない', () => {
  const unsupported = '■検索で見つかった資料（裏付けには使えませんでした）\n- SAMPLE-09.pdf p.2';
  assert.equal(
    formatResearchAnswer(unsupported, { omitSourceList: true }),
    '### 検索で見つかった資料（裏付けには使えませんでした）\n\n- SAMPLE-09.pdf p.2',
  );
  assert.equal(
    formatResearchAnswer('■根拠資料\n- 該当する根拠資料は見つかりませんでした。', { omitSourceList: true }),
    '該当する根拠資料は見つかりませんでした。',
  );
});

test('空・文字列でない値はそのまま返す。途中まで（表示中）の本文でも壊れない', () => {
  assert.equal(formatResearchAnswer(''), '');
  assert.equal(formatResearchAnswer(undefined), undefined);
  assert.equal(formatResearchAnswer('■結論の候'), '### 結論の候');
  assert.equal(formatResearchAnswer('a\r\n■b\r\nc'), 'a\n\n### b\n\nc');
});

test('「/」で並べた出典は番号の印だけになり、同じ資料の別ページは 1 つにまとまる', () => {
  const targets = ['SAMPLE-01.pdf', 'SAMPLE-02.pdf', 'SAMPLE-03.pdf', 'SAMPLE-04.pdf'].map((name) => ({
    names: [name], href: `/doc?uri=${name}`, pageHref: (page) => `/doc?uri=${name}#page=${page}`,
  }));
  const result = numberCitedNames(formatResearchAnswer(ANSWER, { omitSourceList: true }), targets);
  const plain = result.markdown.replace(/\[(\d+)\]\(<[^>]*>(?: "[^"]*")?\)/gu, '[$1]');
  assert.ok(plain.includes('- 機種A: 表がある。[2]\n'));
  assert.ok(plain.includes('- 機種B: 個別の表がある。[3][4]'));
  assert.equal(result.namesKept, 0);
  assert.deepEqual(result.cited.map((entry) => [entry.number, entry.pages]), [
    [1, [1]], [2, [341, 340, 357]], [3, [16]], [4, [14]],
  ]);
});

test('回答のカードは、オンのじっくりの回答だけ本文を整える', () => {
  const bubble = read('../src/components/chat/ChatMessageBubble.tsx');
  assert.match(bubble, /answerFirst && message\.responseType === 'research'\s*\? formatResearchAnswer\(/u);
  // 番号を数える本文と、画面に出す本文が同じ整え方を通る
  assert.equal((bubble.match(/displayMarkdown\(/gu) || []).length, 3);
});

test('抜粋を省くときは、主張の下の引用の行だけが消える', () => {
  const text = formatResearchAnswer(ANSWER, { omitQuotes: true });
  assert.equal(text.includes('『'), false);
  assert.equal(/^\s*>/mu.test(text), false);
  assert.ok(text.includes('- 溶接の項に基準がある。（SAMPLE-01.pdf p.1）\n\n### 観点ごとの事実'));
  // 省かないときは残る
  assert.ok(formatResearchAnswer(ANSWER).includes('  > 『溶接脚長 溶接長さ』'));
});
