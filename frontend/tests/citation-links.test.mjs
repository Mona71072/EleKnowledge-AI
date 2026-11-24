import assert from 'node:assert/strict';
import test from 'node:test';
import { knowhowCardAnchor, linkCitedNames, numberCitedNames } from '../src/lib/citation-links.mjs';

const DOC = { names: ['TI-1158.pdf', 'テクニカルインフォメーション'], href: '/doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf' };

test('links only names of documents that the answer actually returned', () => {
  const out = linkCitedNames('**TI-1158.pdf** と TI-1158 と TI-9999.pdf を参照', [DOC]);
  assert.equal(out, '**[TI-1158.pdf](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf>)** と [TI-1158](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf>) と TI-9999.pdf を参照');
});

test('does not match inside longer words, code or existing links', () => {
  const text = 'TI-11580 / `TI-1158.pdf` / [TI-1158.pdf](https://x) / xTI-1158';
  assert.equal(linkCitedNames(text, [DOC]), text);
});

test('prefers the longest name and ignores unsafe or short names and hrefs', () => {
  const targets = [
    { names: ['C-8-S438'], href: '/doc?a' },
    { names: ['C-8-S438-K21-J-_.pdf'], href: '/doc?b' },
    { names: ['abc', 'x(y)z1'], href: '/doc?c' },
    { names: ['SAFE-NAME'], href: 'javascript:alert(1) x' },
  ];
  assert.equal(linkCitedNames('C-8-S438-K21-J-_.pdf と C-8-S438 と abc と SAFE-NAME', targets),
    '[C-8-S438-K21-J-_.pdf](</doc?b>) と [C-8-S438](</doc?a>) と abc と SAFE-NAME');
});

test('括弧つきのページ表記（全角・半角）も、そのページを開くリンクにする', () => {
  const target = { names: ['TI-1158.pdf'], href: '/doc?top', pageHref: (page) => `/doc?page=${page}` };
  assert.equal(linkCitedNames('TI-1158.pdf（p.8）を参照', [target]), '[TI-1158.pdf（p.8）](</doc?page=8>)を参照');
  assert.equal(linkCitedNames('TI-1158.pdf (p.12) を参照', [target]), '[TI-1158.pdf (p.12)](</doc?page=12>) を参照');
  assert.equal(linkCitedNames('TI-1158.pdf p.3 を参照', [target]), '[TI-1158.pdf p.3](</doc?page=3>) を参照');
  // 括弧が閉じていないときはページとして扱わない（資料へのリンクだけ）
  assert.equal(linkCitedNames('TI-1158.pdf（p.8 を参照', [target]), '[TI-1158.pdf](</doc?top>)（p.8 を参照');
});

test('同じ資料の続きのページ（, ・ 、で並ぶ p.N）も、それぞれのページを開くリンクにする', () => {
  const target = { names: ['TI-1158.pdf'], href: '/doc?top', pageHref: (page) => `/doc?page=${page}` };
  assert.equal(
    linkCitedNames('TI-1158.pdf p.5, p.10：荷重', [target]),
    '[TI-1158.pdf p.5](</doc?page=5>), [p.10](</doc?page=10>)：荷重',
  );
  assert.equal(
    linkCitedNames('TI-1158.pdf p.4・p.20・p.22、別の資料', [target]),
    '[TI-1158.pdf p.4](</doc?page=4>)・[p.20](</doc?page=20>)・[p.22](</doc?page=22>)、別の資料',
  );
  // ページを開けない対象（法令など）は、続きのページも文字のまま
  const law = { names: ['建築基準法施行令'], href: 'https://laws.e-gov.go.jp/law/x' };
  assert.equal(linkCitedNames('建築基準法施行令 p.3, p.4', [law]), '[建築基準法施行令](<https://laws.e-gov.go.jp/law/x>) p.3, p.4');
  // 資料名から離れたページ表記は触らない
  assert.equal(linkCitedNames('TI-1158.pdf を参照。p.3 と p.4', [target]), '[TI-1158.pdf](</doc?top>) を参照。p.3 と p.4');
});

test('returns the input unchanged without targets', () => {
  assert.equal(linkCitedNames('本文', []), '本文');
  assert.equal(linkCitedNames('', [DOC]), '');
});

test('card anchors are stable and safe', () => {
  assert.equal(knowhowCardAnchor('senpai-turn-1', 'KH-ALL-1D2G_PAD.324'), 'senpai-turn-1-card-KH-ALL-1D2G-PAD-324');
});

const PAGED = {
  names: ['TI-1158.pdf'],
  href: '/doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf',
  pageHref: (page) => `/doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf#page=${page}`,
};

test('links "name p.N" to that page when the target can open pages', () => {
  // じっくりモードの回答は「資料名 p.N」で根拠を示す（2026-11-12 段階 1'）。
  assert.equal(
    linkCitedNames('値は10です（TI-1158.pdf p.3 / TI-1158 P.12）', [PAGED]),
    '値は10です（[TI-1158.pdf p.3](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf#page=3>) / [TI-1158 P.12](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf#page=12>)）',
  );
  assert.equal(
    linkCitedNames('- TI-1158.pdf p.45（共通資料）', [PAGED]),
    '- [TI-1158.pdf p.45](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf#page=45>)（共通資料）',
  );
});

test('keeps the document link when the page is absent, invalid or not supported', () => {
  assert.equal(linkCitedNames('TI-1158.pdf を参照', [PAGED]), '[TI-1158.pdf](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf>) を参照');
  assert.equal(
    linkCitedNames('TI-1158.pdf p.12345', [PAGED]),
    '[TI-1158.pdf](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf>) p.12345',
  );
  // 法令は e-Gov の URL のまま（ページ指定を付けない）。
  const law = { names: ['昭和二十五年法律第二百一号 第三十四条'], href: 'https://laws.e-gov.go.jp/law/325AC0000000201#Mp-At_34' };
  assert.equal(
    linkCitedNames('昭和二十五年法律第二百一号 第三十四条 p.2', [law]),
    '[昭和二十五年法律第二百一号 第三十四条](<https://laws.e-gov.go.jp/law/325AC0000000201#Mp-At_34>) p.2',
  );
  assert.equal(
    linkCitedNames('TI-1158.pdf p.3', [{ ...PAGED, pageHref: () => 'bad href' }]),
    '[TI-1158.pdf](</doc?uri=s3%3A%2F%2Fb%2FTI-1158.pdf>) p.3',
  );
});

const DOCS = [
  { names: ['GM-01-05-D.pdf'], href: '/doc?a', pageHref: (page) => `/doc?a&p=${page}` },
  { names: ['TI-1404.pdf', 'テクニカルインフォメーション'], href: '/doc?b', pageHref: (page) => `/doc?b&p=${page}` },
  { names: ['建築基準法施行令'], href: 'https://laws.e-gov.go.jp/law/x' },
];
// 読みやすくするため、印の中身（リンク先と title）を外して番号だけにする
const plain = (markdown) => markdown.replace(/\[(\d+)\]\(<[^>]*>(?: "[^"]*")?\)/g, '[$1]');

test('番号の印: 本文に出てきた順に番号を振り、同じ資料は同じ番号にする', () => {
  const { markdown, cited } = numberCitedNames('根拠は（TI-1404.pdf p.4）と（GM-01-05-D.pdf p.2）、さらに（TI-1404.pdf p.9）', DOCS);
  assert.equal(markdown, '根拠は[1](</doc?b&p=4> "TI-1404.pdf p.4")と[2](</doc?a&p=2> "GM-01-05-D.pdf p.2")、さらに[1](</doc?b&p=9> "TI-1404.pdf p.9")');
  assert.deepEqual(cited, [
    { targetIndex: 1, number: 1, pages: [4, 9] },
    { targetIndex: 0, number: 2, pages: [2] },
  ]);
});

test('番号の印: 出典の位置（文末・括弧の中・出典の並び）は番号だけにし、括弧と区切りを取り除く', () => {
  const out = (text) => plain(numberCitedNames(text, DOCS).markdown);
  assert.equal(out('作成するとされています（GM-01-05-D.pdf p.2）。'), '作成するとされています[1]。');
  assert.equal(out('看板も要る（GM-01-05-D.pdf p.5、TI-1404.pdf p.4）。'), '看板も要る[1][2]。');
  assert.equal(out('数値が載っている GM-01-05-D.pdf p.2。'), '数値が載っている [1]。');
  assert.equal(out('数値が載っている GM-01-05-D.pdf p.2'), '数値が載っている [1]');
  assert.equal(out('各資料（例：GM-01-05-D.pdf p.16、TI-1404.pdf p.2・p.9）に数値がある'), '各資料（例：[1][2]）に数値がある');
  assert.equal(out('**根拠**: **GM-01-05-D.pdf p.2**'), '**根拠**: **[1]**');
});

test('番号の印: 資料名が文の一部（主語など）のときは、資料名を残して番号を添える', () => {
  const out = (text) => plain(numberCitedNames(text, DOCS).markdown);
  assert.equal(out('- GM-01-05-D.pdf p.1：外観評価基準が示されている。'), '- GM-01-05-D.pdf[1]：外観評価基準が示されている。');
  assert.equal(out('TI-1404.pdfはエスカレーター向けの記載です。'), 'TI-1404.pdf[1]はエスカレーター向けの記載です。');
  assert.equal(out('見当たらず、GM-01-05-D.pdf内の書類、TI-1404.pdf内の掲示物に分かれる'), '見当たらず、GM-01-05-D.pdf[1]内の書類、TI-1404.pdf[2]内の掲示物に分かれる');
  assert.equal(out('GM-01-05-D.pdf p.4・p.20・p.22 に数値がある'), 'GM-01-05-D.pdf[1] に数値がある');
  assert.equal(out('GM-01-05-D.pdf p.5 と TI-1404.pdf p.2 を見比べる'), 'GM-01-05-D.pdf[1] と TI-1404.pdf[2] を見比べる');
  // 括弧の中でも、資料名が文の一部なら残す
  assert.equal(out('様式（GM-01-05-D.pdf内に含まれる可能性がある）'), '様式（GM-01-05-D.pdf[1]内に含まれる可能性がある）');
});

test('番号の印: 行の頭（箇条書きの先頭・太字の先頭）の資料名は残す。括弧で始まる出典の行は番号だけ', () => {
  const out = (text) => plain(numberCitedNames(text, DOCS).markdown);
  assert.equal(out('- 許容誤差：±100mm\n  - GM-01-05-D.pdf p.81\n  - TI-1404.pdf'), '- 許容誤差：±100mm\n  - GM-01-05-D.pdf[1]\n  - TI-1404.pdf[2]');
  assert.equal(out('1. GM-01-05-D.pdf p.2\n2. **TI-1404.pdf p.4**'), '1. GM-01-05-D.pdf[1]\n2. **TI-1404.pdf[2]**');
  assert.equal(out('- 堅固な場所に取り付ける\n（GM-01-05-D.pdf p.1）'), '- 堅固な場所に取り付ける\n[1]');
  assert.equal(out('GM-01-05-D.pdf p.2'), 'GM-01-05-D.pdf[1]');
});

test('番号の印: 同じ資料を別ページで並べて挙げたときは、印を 1 つにまとめる（ページは一覧に入る）', () => {
  const { markdown, cited } = numberCitedNames('手順は次のとおり\n（GM-01-05-D.pdf p.110、GM-01-05-D.pdf p.111）', DOCS);
  assert.equal(plain(markdown), '手順は次のとおり\n[1]');
  assert.deepEqual(cited, [{ targetIndex: 0, number: 1, pages: [110, 111] }]);
  // 番号が違えば、まとめない
  assert.equal(plain(numberCitedNames('根拠（GM-01-05-D.pdf p.1、TI-1404.pdf p.2、GM-01-05-D.pdf p.3）', DOCS).markdown), '根拠[1][2][1]');
});

test('番号の印: 資料名を残すときも、リンク先は本文のページ', () => {
  const { markdown, cited } = numberCitedNames('GM-01-05-D.pdf p.4・p.20 に数値がある', DOCS);
  assert.equal(markdown, 'GM-01-05-D.pdf[1](</doc?a&p=4> "GM-01-05-D.pdf p.4") に数値がある');
  assert.deepEqual(cited, [{ targetIndex: 0, number: 1, pages: [4, 20] }]);
});

test('番号の印: 括弧の中に引用文があれば、括弧は残す（出典の直後の「」は出典の位置として扱う）', () => {
  const { markdown } = numberCitedNames('記載がある（GM-01-05-D.pdf p.5「客先毎の一覧を確認する」）', DOCS);
  assert.equal(plain(markdown), '記載がある（[1]「客先毎の一覧を確認する」）');
});

test('番号の印: ページを開けない対象（法令）は、ページ表記を文字のまま残す', () => {
  const { markdown, cited } = numberCitedNames('根拠は建築基準法施行令 p.3 を確認。出典（建築基準法施行令）', DOCS);
  assert.equal(markdown, '根拠は建築基準法施行令[1](<https://laws.e-gov.go.jp/law/x> "建築基準法施行令") p.3 を確認。出典[1](<https://laws.e-gov.go.jp/law/x> "建築基準法施行令")');
  assert.deepEqual(cited.map((c) => c.pages), [[]]);
});

test('番号の印: 渡した一覧に無い名前・コードの中・既存のリンクは触らない。資料が無ければそのまま返す', () => {
  const text = 'TI-9999.pdf p.1 / `TI-1404.pdf p.4` / [TI-1404.pdf](https://x)';
  assert.deepEqual(numberCitedNames(text, DOCS), { markdown: text, cited: [], namesKept: 0 });
  assert.deepEqual(numberCitedNames('本文', []), { markdown: '本文', cited: [], namesKept: 0 });
});

test('番号の印: 拡張子なしの書き方と、資料の題でも当たる（title は渡した名前）', () => {
  const { markdown } = numberCitedNames('出典（TI-1404 p.4）、参考（テクニカルインフォメーション）', DOCS);
  assert.equal(markdown, '出典[1](</doc?b&p=4> "TI-1404.pdf p.4")、参考[1](</doc?b> "テクニカルインフォメーション")');
});

test('does not link names whose href uses a script or other non-web scheme', () => {
  const text = 'TI-1158.pdf と LAW-NAME を参照';
  for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
    assert.equal(linkCitedNames(text, [{ names: ['TI-1158.pdf', 'LAW-NAME'], href }]), text, href);
  }
  assert.equal(linkCitedNames('LAW-NAME', [{ names: ['LAW-NAME'], href: 'https://laws.e-gov.go.jp/law/123' }]),
    '[LAW-NAME](<https://laws.e-gov.go.jp/law/123>)');
});

test('does not link a page href that uses a script scheme', () => {
  const out = linkCitedNames('TI-1158.pdf p.3', [{ names: ['TI-1158.pdf'], href: '/doc?a', pageHref: () => 'javascript:alert(1)' }]);
  assert.equal(out, '[TI-1158.pdf](</doc?a>) p.3');
});
