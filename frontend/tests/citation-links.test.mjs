import assert from 'node:assert/strict';
import test from 'node:test';
import { citationLinkHrefs, knowhowCardAnchor, lawCitationNames, linkCitedNames, numberCitedNames } from '../src/lib/citation-links.mjs';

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

// 同じ法令の別の条文（法令は条文ごとに 1 件の資料。法令名は同じで、リンクは条文の位置まで付く）
const LAW_URL = 'https://laws.e-gov.go.jp/law/325CO0000000338';
const lawArticle = (provision, anchor) => ({
  names: [`昭和二十五年政令第三百三十八号 ${provision}`, '建築基準法施行令'],
  href: `${LAW_URL}#${anchor}`,
  provision,
});
const ART_129_3 = lawArticle('第百二十九条の三', 'Mp-At_129_3');
const ART_129_4 = lawArticle('第百二十九条の四', 'Mp-At_129_4');
const TWO_ARTICLES = [ART_129_3, ART_129_4];
// 条文を決められないときの行き先（条文の位置を外した、法令全体の URL）
const LAW_TOP = `[建築基準法施行令](<${LAW_URL}>)`;

test('同じ法令名の資料が複数あるとき、本文に書かれた条文の資料をリンクにする', () => {
  const linked = (anchor) => `[建築基準法施行令](<${LAW_URL}#${anchor}>)`;
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の四 では、かごの構造を定めています。', TWO_ARTICLES),
    `${linked('Mp-At_129_4')} 第百二十九条の四 では、かごの構造を定めています。`);
  // 並びが逆でも、先に渡した資料ではなく条文で決まる
  assert.equal(linkCitedNames('建築基準法施行令第百二十九条の三第一項', [ART_129_4, ART_129_3]),
    `${linked('Mp-At_129_3')}第百二十九条の三第一項`);
  // 数字の書き方（半角・全角）、法令番号の括弧書き、太字、「の」、括弧に入った条文
  assert.equal(linkCitedNames('建築基準法施行令第129条の4', TWO_ARTICLES), `${linked('Mp-At_129_4')}第129条の4`);
  assert.equal(linkCitedNames('建築基準法施行令 第１２９条の４', TWO_ARTICLES), `${linked('Mp-At_129_4')} 第１２９条の４`);
  assert.equal(linkCitedNames('建築基準法施行令（昭和二十五年政令第三百三十八号）第百二十九条の四', TWO_ARTICLES),
    `${linked('Mp-At_129_4')}（昭和二十五年政令第三百三十八号）第百二十九条の四`);
  assert.equal(linkCitedNames('**建築基準法施行令** 第百二十九条の四', TWO_ARTICLES), `**${linked('Mp-At_129_4')}** 第百二十九条の四`);
  assert.equal(linkCitedNames('建築基準法施行令の第百二十九条の四', TWO_ARTICLES), `${linked('Mp-At_129_4')}の第百二十九条の四`);
  assert.equal(linkCitedNames('建築基準法施行令（第百二十九条の四）', TWO_ARTICLES), `${linked('Mp-At_129_4')}（第百二十九条の四）`);
});

test('同じ法令名の資料が複数あり、条文を決められないときは、法令全体へのリンクにする（別の条文を開かない）', () => {
  // 条文が書かれていない
  assert.equal(linkCitedNames('建築基準法施行令では、かごの構造を定めています。', TWO_ARTICLES), `${LAW_TOP}では、かごの構造を定めています。`);
  // 返した資料に無い条文
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の五', TWO_ARTICLES), `${LAW_TOP} 第百二十九条の五`);
  // 「第百二十九条」の資料を、本文の「第百二十九条の四」に当てない
  const ART_129 = lawArticle('第百二十九条', 'Mp-At_129');
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の四', [ART_129, ART_129_3]), `${LAW_TOP} 第百二十九条の四`);
  // 別の法令（条文の位置を外した URL が違う）が同じ名前に混ざるときは、法令を決められないのでリンクにしない
  const otherLaw = { names: ['建築基準法施行令'], href: 'https://laws.e-gov.go.jp/law/OTHER#Mp-At_1', provision: '第一条' };
  const mixedLaws = '建築基準法施行令では';
  assert.equal(linkCitedNames(mixedLaws, [ART_129_4, otherLaw]), mixedLaws);
  // 資料名（法令番号＋条文）が、枝番の付いた別の条文の頭に当たったときは、リンクにしない（条文の途中までの文字をリンクにしない）
  const numbered = '昭和二十五年政令第三百三十八号 第百二十九条の四';
  assert.equal(linkCitedNames(numbered, [ART_129]), numbered);
  // 「の一部」は条文の番号の続きではない
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の一部', [ART_129, ART_129_3]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129>) 第百二十九条の一部`);
});

test('法令名に当たる資料が 1 件のとき: 条文が無ければその条文のリンク、違う条文が書かれていれば法令全体へのリンク', () => {
  assert.equal(linkCitedNames('建築基準法施行令では、かごの構造を定めています。', [ART_129_4]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>)では、かごの構造を定めています。`);
  assert.equal(linkCitedNames('建築基準法施行令 第129条の4', [ART_129_4]), `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第129条の4`);
  assert.equal(linkCitedNames('建築基準法施行令 第百三十条', [ART_129_4]), `${LAW_TOP} 第百三十条`);
  // 資料名（法令番号＋条文）は、今までどおりその条文のリンク
  assert.equal(linkCitedNames('昭和二十五年政令第三百三十八号 第百二十九条の四 による', TWO_ARTICLES),
    `[昭和二十五年政令第三百三十八号 第百二十九条の四](<${LAW_URL}#Mp-At_129_4>) による`);
});

test('範囲指定の条文と、条文を持たない資料（附則など。法令全体の URL）', () => {
  const range = { ...lawArticle('第二十九条から第三十一条まで', ''), href: LAW_URL };
  assert.equal(linkCitedNames('建築基準法施行令 第29条から第31条まで', [range, ART_129_4]),
    `[建築基準法施行令](<${LAW_URL}>) 第29条から第31条まで`);
  // 条文を持たない資料だけなら、今までどおり先に渡した資料（リンク先は同じ法令全体の URL）
  const supplementary = [
    { names: ['昭和二十五年政令第三百三十八号 SupplProvision', '建築基準法施行令'], href: LAW_URL },
    { names: ['昭和二十五年政令第三百三十八号 AppdxTable', '建築基準法施行令'], href: LAW_URL },
  ];
  assert.equal(linkCitedNames('建築基準法施行令の附則', supplementary), `[建築基準法施行令](<${LAW_URL}>)の附則`);
  // 条文を持つ資料と混ざり、リンク先が 1 つに決まらないときは、法令全体へのリンク
  assert.equal(linkCitedNames('建築基準法施行令では', [supplementary[0], ART_129_4]), `${LAW_TOP}では`);
});

test('枝番が続く別の条文（第百二十九条の四十）を、第百二十九条の四の資料に当てない', () => {
  for (const rest of ['第129条の40', ' 第百二十九条の四十']) {
    assert.equal(linkCitedNames(`建築基準法施行令${rest}`, [ART_129_4]), `${LAW_TOP}${rest}`);
    assert.deepEqual(numberCitedNames(`建築基準法施行令${rest}`, [ART_129_4]), { markdown: `${LAW_TOP}${rest}`, cited: [], namesKept: 0 });
  }
  const numberedName = '昭和二十五年政令第三百三十八号 第百二十九条の四十';
  assert.equal(linkCitedNames(numberedName, [ART_129_4]), numberedName);
  assert.deepEqual(numberCitedNames(numberedName, [ART_129_4]), { markdown: numberedName, cited: [], namesKept: 0 });
  // 条文の後ろに空白をはさんだ数字は、番号の続きではない
  assert.equal(linkCitedNames('建築基準法施行令 第129条の4 3階以上', [ART_129_4]), `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第129条の4 3階以上`);
  // 条文のすぐ後ろに空白なしで太字の数字が続く書き方は、番号の続きと見分けられないので、法令全体へのリンクに倒す
  assert.equal(linkCitedNames('建築基準法施行令 第129条の4**3階以上が対象**', [ART_129_4]), `${LAW_TOP} 第129条の4**3階以上が対象**`);
  // 枝番の前に空白が入った書き方（「第129条 の4」）を、第129条の資料に当てない
  const ART_129 = lawArticle('第百二十九条', 'Mp-At_129');
  assert.equal(linkCitedNames('建築基準法施行令 第129条 の4', [ART_129, ART_129_3]), `${LAW_TOP} 第129条 の4`);
  // 枝番の前後に空白があっても、第129条の資料へ誤リンクせず、返却資料がある枝番を選ぶ
  assert.equal(
    linkCitedNames('建築基準法施行令 第129条 の 4', [ART_129, ART_129_4]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第129条 の 4`,
  );
  const spacedName = '昭和二十五年政令第三百三十八号 第百二十九条 の四';
  assert.equal(linkCitedNames(spacedName, [ART_129, ART_129_3]), spacedName);
  // 単一アスタリスクで枝番が強調されても、枝番前の条文名だけをリンクしない
  const emphasizedBranch = '昭和二十五年政令第三百三十八号 第百二十九条*の四*';
  assert.equal(linkCitedNames(emphasizedBranch, [ART_129]), emphasizedBranch);
  assert.equal(
    linkCitedNames('建築基準法施行令 第129条*の4*', [ART_129, ART_129_4]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第129条*の4*`,
  );
  // 条文を含む資料名の後ろも、空白を含む枝番の続きを読み飛ばさない
  const spacedTail = '昭和二十五年政令第三百三十八号 第百二十九条 の 四';
  assert.equal(linkCitedNames(spacedTail, [ART_129]), spacedTail);
  // 多段枝番の途中に空白が入っても、完全一致する返却資料を選ぶ
  const ART_129_13 = lawArticle('第百二十九条の十三', 'Mp-At_129_13');
  const ART_129_13_3 = lawArticle('第百二十九条の十三の三', 'Mp-At_129_13_3');
  const spacedMultiBranch = '建築基準法施行令 第129条 の 13 の 3';
  assert.equal(
    linkCitedNames(spacedMultiBranch, [ART_129, ART_129_13, ART_129_13_3]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129_13_3>) 第129条 の 13 の 3`,
  );
  // 第129条の13までしか資料がない場合、より短い枝番にはリンクしない
  assert.equal(linkCitedNames(spacedMultiBranch, [ART_129_13]), `${LAW_TOP} 第129条 の 13 の 3`);
});

test('「の」＋数字のすぐ後ろが「つ・項・号・件」のときは、枝番と読まない（数量や項の番号で別の条文を開かない）', () => {
  const ART_129 = lawArticle('第百二十九条', 'Mp-At_129');
  const ART_129_4 = lawArticle('第百二十九条の四', 'Mp-At_129_4');
  const linked = (anchor) => `[建築基準法施行令](<${LAW_URL}#${anchor}>)`;
  const cases = [
    // [本文の条文の後ろ, 出典（左から順に渡す）, リンク先, numberCitedNames の targetIndex]
    [' 第129条の 3つの要件', [ART_129, ART_129_3], 'Mp-At_129', 0],
    [' 第129条 の 4項を参照。', [ART_129, ART_129_4], 'Mp-At_129', 0],
    [' 第129条の3つの要件', [ART_129, ART_129_3], 'Mp-At_129', 0],
    [' 第百二十九条の三つの要件', [ART_129, ART_129_3], 'Mp-At_129', 0],
    [' 第129条の2号', [ART_129, lawArticle('第百二十九条の二', 'Mp-At_129_2')], 'Mp-At_129', 0],
    [' 第129条 の 2件の改正', [ART_129, lawArticle('第百二十九条の二', 'Mp-At_129_2')], 'Mp-At_129', 0],
    // 「第」で始まる項の書き方は、今までどおり枝番の条文
    [' 第129条 の 4第1項', [ART_129, ART_129_4], 'Mp-At_129_4', 1],
  ];
  for (const [rest, targets, anchor, targetIndex] of cases) {
    assert.equal(linkCitedNames(`建築基準法施行令${rest}`, targets), `${linked(anchor)}${rest}`, rest);
    assert.deepEqual(numberCitedNames(`建築基準法施行令${rest}`, targets).cited, [{ targetIndex, number: 1, pages: [] }], rest);
  }
});

test('画面と同じ名前（法令名＋条文）の出典でも、条文の後ろの数量を枝番と読まない', () => {
  // 画面は lawCitationNames で「法令名 条文」の名前も渡す。本文がその名前と同じ書き方（漢数字・空白 1 つ）でも、後ろが数量なら法令名で決め直す
  const screenTarget = (provision, anchor) => ({
    names: lawCitationNames('建築基準法施行令', '建築基準法施行令', provision), href: `${LAW_URL}#${anchor}`, provision,
  });
  const targets = [screenTarget('第百二十九条', 'Mp-At_129'), screenTarget('第百二十九条の三', 'Mp-At_129_3')];
  const to129 = `(<${LAW_URL}#Mp-At_129>)`;
  const cases = [
    // [本文, リンクにした結果]。行き先はどれも第129条（第129条の3 ではない）
    ['建築基準法施行令 第百二十九条の三つの要件', `[建築基準法施行令 第百二十九条]${to129}の三つの要件`],
    ['建築基準法施行令 第百二十九条の三項', `[建築基準法施行令 第百二十九条]${to129}の三項`],
    ['建築基準法施行令 第129条の 3つの要件', `[建築基準法施行令]${to129} 第129条の 3つの要件`],
  ];
  for (const [text, expected] of cases) {
    assert.equal(linkCitedNames(text, targets), expected, text);
    assert.deepEqual(numberCitedNames(text, targets).cited, [{ targetIndex: 0, number: 1, pages: [] }], text);
  }
  // 数量が続かなければ、今までどおり名前（法令名＋条文）ごとリンクにする
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の三 では', targets),
    `[建築基準法施行令 第百二十九条の三](<${LAW_URL}#Mp-At_129_3>) では`);
});

test('条文だけが太字のときも、条文で相手を決める', () => {
  const text = '建築基準法施行令 **第百二十九条の四**';
  assert.equal(linkCitedNames(text, TWO_ARTICLES), `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) **第百二十九条の四**`);
  assert.equal(linkCitedNames(text, [ART_129_3]), `${LAW_TOP} **第百二十九条の四**`);
});

test('太字の印が条文の途中や括弧の中にあっても、別の条文に当てない', () => {
  const ART_129 = lawArticle('第百二十九条', 'Mp-At_129');
  const linked = `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>)`;
  for (const rest of [' **第129条**の4', '（**第129条の4**）']) {
    assert.equal(linkCitedNames(`建築基準法施行令${rest}`, [ART_129, ART_129_4]), `${linked}${rest}`);
    assert.equal(linkCitedNames(`建築基準法施行令${rest}`, [ART_129]), `${LAW_TOP}${rest}`);
  }
  // 資料名（法令番号＋条文）の後ろの枝番だけが太字
  const numbered = '昭和二十五年政令第三百三十八号 第百二十九条**の四**';
  assert.equal(linkCitedNames(numbered, [ART_129]), numbered);
});

test('資料名（法令番号＋条文）の後ろに別の条文が書かれていても、資料名の条文のリンクのまま', () => {
  const text = '昭和二十五年政令第三百三十八号 第百二十九条の四（第百二十九条の三参照）';
  assert.equal(linkCitedNames(text, TWO_ARTICLES),
    `[昭和二十五年政令第三百三十八号 第百二十九条の四](<${LAW_URL}#Mp-At_129_4>)（第百二十九条の三参照）`);
});

test('附則の条文は、附則の資料があるときだけその資料に当てる（本則の条文に当てず、法令全体へのリンクにする）', () => {
  // 取り込みの処理が作る附則の表記は「附則第1条」。附則のリンクは法令全体の URL
  const supplementary = { names: ['昭和二十五年政令第三百三十八号 附則第1条', '建築基準法施行令'], href: LAW_URL, provision: '附則第1条' };
  for (const rest of ['附則第1条', ' 附則第一条', 'の附則']) {
    assert.equal(linkCitedNames(`建築基準法施行令${rest}`, [ART_129_3]), `${LAW_TOP}${rest}`);
  }
  assert.equal(linkCitedNames('建築基準法施行令附則第一条', [ART_129_3, supplementary]), `[建築基準法施行令](<${LAW_URL}>)附則第一条`);
  // 本則の第一条を、附則第1条の資料に当てない
  assert.equal(linkCitedNames('建築基準法施行令 第一条', [supplementary]), `${LAW_TOP} 第一条`);
  // 附則の枝番は、取り込みの処理の表記（附則第2の3条）と本文の書き方（附則第二条の三）が違っても当たる
  const branch = { names: ['昭和二十五年政令第三百三十八号 附則第2の3条', '建築基準法施行令'], href: LAW_URL, provision: '附則第2の3条' };
  assert.equal(linkCitedNames('建築基準法施行令 附則第二条の三', [ART_129_3, branch]), `[建築基準法施行令](<${LAW_URL}>) 附則第二条の三`);
  assert.equal(linkCitedNames('建築基準法施行令 附則第二条の四', [ART_129_3, branch]), `${LAW_TOP} 附則第二条の四`);
});

test('別の法令の名前の頭（「建築基準法施行令」の中の「建築基準法」）をリンクにしない', () => {
  const act = { names: ['昭和二十五年法律第二百一号 第六条', '建築基準法'], href: 'https://laws.e-gov.go.jp/law/325AC0000000201#Mp-At_6', provision: '第六条' };
  for (const text of ['建築基準法施行令 第百二十九条の四', '建築基準法施行規則では', '建築基準法施行細則', '建築基準法**施行令**第百二十九条の四']) {
    assert.equal(linkCitedNames(text, [act]), text);
    assert.deepEqual(numberCitedNames(text, [act]), { markdown: text, cited: [], namesKept: 0 });
  }
  assert.equal(linkCitedNames('建築基準法 第六条', [act]), '[建築基準法](<https://laws.e-gov.go.jp/law/325AC0000000201#Mp-At_6>) 第六条');
  // 両方の資料があれば、長い方の名前で当たる
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の四', [act, ART_129_4]), `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第百二十九条の四`);
});

test('法令を改正する別の法令の名前（「…の一部を改正する政令」）は、リンクにしない', () => {
  const text = '建築基準法施行令の一部を改正する政令の附則を参照。';
  assert.equal(linkCitedNames(text, TWO_ARTICLES), text);
  assert.deepEqual(numberCitedNames(text, TWO_ARTICLES), { markdown: text, cited: [], namesKept: 0 });
  // 種類の前に役所の名前が付く形（内閣府令・国土交通省令）
  const rule = { names: lawCitationNames('昭和三十五年総理府令第六十号 第一条', '道路交通法施行規則', '第一条'), href: 'https://laws.e-gov.go.jp/law/335M50000002060#Mp-At_1', provision: '第一条' };
  for (const amending of ['道路交通法施行規則の一部を改正する内閣府令の附則を参照。', '道路交通法施行規則の一部を改正する国土交通省令',
    '道路交通法施行規則の一部を改正する国家公安委員会規則',
    '道路交通法施行規則の一部を改正する総理府令（昭和45年総理府令第28号）附則第4項を参照。']) {
    assert.equal(linkCitedNames(amending, [rule]), amending);
    assert.deepEqual(numberCitedNames(amending, [rule]), { markdown: amending, cited: [], namesKept: 0 });
  }
});

test('本文に作りうるリンク先の一覧: 資料のリンク先と、法令では法令全体の URL（描画側が許可する href）', () => {
  const hrefs = citationLinkHrefs([
    ART_129_4,
    { names: ['GM-01-05-D.pdf'], href: '/doc?a' },
    { names: ['card'], href: '#lane-normal-card-1' },
    { names: ['unsafe'], href: 'javascript:alert(1)' },
    { names: ['none'], href: undefined },
  ]);
  assert.deepEqual([...hrefs].sort(), ['#lane-normal-card-1', '/doc?a', LAW_URL, `${LAW_URL}#Mp-At_129_4`].sort());
  // linkCitedNames が作る法令全体へのリンクは、この一覧に入っている
  const linked = linkCitedNames('建築基準法施行令 第百二十九条の四十を参照。', [ART_129_4]);
  assert.equal(linked, `${LAW_TOP} 第百二十九条の四十を参照。`);
  assert.ok(hrefs.has(LAW_URL));
});

test('同じ URL の条文が複数あるとき（附則の条文どうし）、法令名だけの文には番号を付けない', () => {
  const supplementary = (provision) => ({ names: [`昭和二十五年政令第三百三十八号 ${provision}`, '建築基準法施行令'], href: LAW_URL, provision });
  const targets = [supplementary('附則第1条'), supplementary('附則第2条')];
  for (const ordered of [targets, [...targets].reverse()]) {
    assert.equal(linkCitedNames('建築基準法施行令について。', ordered), `${LAW_TOP}について。`);
    assert.deepEqual(numberCitedNames('建築基準法施行令について。', ordered), { markdown: `${LAW_TOP}について。`, cited: [], namesKept: 0 });
  }
});

test('番号の印: 番号を 1 つも付けていないときは、もとからある番号のリンクのまわりを整形しない', () => {
  const text = '建築基準法施行令について。\n\n`（[2](<https://example.com/>)）` と（[3](<https://example.com/>)）';
  assert.equal(numberCitedNames(text, TWO_ARTICLES).markdown, `${LAW_TOP}について。\n\n\`（[2](<https://example.com/>)）\` と（[3](<https://example.com/>)）`);
});

// サーバーが API の引用から本文に足す出典の表記「（法令名 条文）」（データの表記のまま）
const namedArticle = (provision, anchor) => ({
  names: lawCitationNames(`昭和二十五年政令第三百三十八号 ${provision}`, '建築基準法施行令', provision),
  href: `${LAW_URL}#${anchor}`,
  provision,
});
const NAMED = [namedArticle('第百二十九条の三', 'Mp-At_129_3'), namedArticle('第百二十九条の四', 'Mp-At_129_4')];

test('サーバーが足す出典の表記「（法令名 条文）」は、その条文に完全一致で当たる', () => {
  assert.deepEqual(lawCitationNames('昭和二十五年政令第三百三十八号 第百二十九条の四', '建築基準法施行令', '第百二十九条の四'),
    ['昭和二十五年政令第三百三十八号 第百二十九条の四', '建築基準法施行令 第百二十九条の四', '建築基準法施行令']);
  // 条文の無い資料（附則など）は、法令名と条文をつないだ名前を作らない
  assert.deepEqual(lawCitationNames('昭和二十五年政令第三百三十八号 supplementary', '建築基準法施行令', undefined),
    ['昭和二十五年政令第三百三十八号 supplementary', undefined, '建築基準法施行令']);

  const text = 'かごの構造を定めています（建築基準法施行令 第百二十九条の四）。';
  assert.equal(linkCitedNames(text, NAMED), `かごの構造を定めています（[建築基準法施行令 第百二十九条の四](<${LAW_URL}#Mp-At_129_4>)）。`);
  const { markdown, cited } = numberCitedNames(text, NAMED);
  assert.equal(markdown, `かごの構造を定めています[1](<${LAW_URL}#Mp-At_129_4> "建築基準法施行令 第百二十九条の四")。`);
  assert.deepEqual(cited, [{ targetIndex: 1, number: 1, pages: [] }]);
});

test('サーバーが足す出典の表記: 1 つの括弧に 2 つの条文が並ぶときは、それぞれの条文に当たる', () => {
  const text = '昇降路の構造も定めています（建築基準法施行令 第百二十九条の三、建築基準法施行令 第百二十九条の四）。';
  assert.equal(linkCitedNames(text, NAMED),
    `昇降路の構造も定めています（[建築基準法施行令 第百二十九条の三](<${LAW_URL}#Mp-At_129_3>)、[建築基準法施行令 第百二十九条の四](<${LAW_URL}#Mp-At_129_4>)）。`);
  const { markdown, cited } = numberCitedNames(text, NAMED);
  assert.equal(plain(markdown), '昇降路の構造も定めています[1][2]。');
  assert.deepEqual(cited.map((entry) => entry.targetIndex), [0, 1]);
  // AI が文中に書いた法令名＋条文（空白なし）も、同じ番号になる
  const mixed = numberCitedNames('建築基準法施行令第百二十九条の四に規定があります（建築基準法施行令 第百二十九条の四）。', NAMED);
  assert.equal(plain(mixed.markdown), '建築基準法施行令[1]第百二十九条の四に規定があります[1]。');
  assert.deepEqual(mixed.cited, [{ targetIndex: 1, number: 1, pages: [] }]);
});

test('「法令名 条文」の名前が条文の途中までに当たったときは、法令名で決め直す（リンクを落とさない）', () => {
  const named129 = namedArticle('第百二十九条', 'Mp-At_129');
  const targets = [named129, NAMED[1]];
  // 返した資料に無い枝番 → 法令全体
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の十三の三を参照。', targets), `${LAW_TOP} 第百二十九条の十三の三を参照。`);
  assert.deepEqual(numberCitedNames('建築基準法施行令 第百二十九条の十三の三を参照。', targets),
    { markdown: `${LAW_TOP} 第百二十九条の十三の三を参照。`, cited: [], namesKept: 0 });
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の四十', [NAMED[1]]), `${LAW_TOP} 第百二十九条の四十`);
  // 数字の書き方が違う枝番（「の4」）は、法令名で決め直して、その条文に当たる
  assert.equal(linkCitedNames('建築基準法施行令 第百二十九条の4 では', targets), `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>) 第百二十九条の4 では`);
  const numbered = numberCitedNames('建築基準法施行令 第百二十九条の4 では', targets);
  assert.equal(numbered.markdown, `建築基準法施行令[1](<${LAW_URL}#Mp-At_129_4> "建築基準法施行令") 第百二十九条の4 では`);
  assert.deepEqual(numbered.cited, [{ targetIndex: 1, number: 1, pages: [] }]);
});

test('「…の一部を改正する」が法令の名前でない普通の文は、今までどおりリンクにする', () => {
  assert.equal(linkCitedNames('建築基準法施行令の一部を改正する必要があります。', [ART_129_4]),
    `[建築基準法施行令](<${LAW_URL}#Mp-At_129_4>)の一部を改正する必要があります。`);
  assert.equal(linkCitedNames('運用規程.pdfの一部を改正する予定です。', [{ names: ['運用規程.pdf'], href: '/doc?rule' }]),
    '[運用規程.pdf](</doc?rule>)の一部を改正する予定です。');
  // 後ろに「政令」の字が出てくるだけの文も、法令の名前と読まない
  assert.equal(linkCitedNames('建築基準法施行令の一部を改正する際は政令を確認します。', TWO_ARTICLES), `${LAW_TOP}の一部を改正する際は政令を確認します。`);
});

test('番号の印: 文の一部になっている法令名と条文は残して番号を添える。括弧の中の出典は番号だけ', () => {
  const out = (text) => plain(numberCitedNames(text, NAMED).markdown);
  assert.equal(out('次に確認すべきなのは建築基準法施行令 第百二十九条の四。'), '次に確認すべきなのは建築基準法施行令 第百二十九条の四[1]。');
  assert.equal(out('かごの構造を定めています（建築基準法施行令 第百二十九条の四）。'), 'かごの構造を定めています[1]。');
  // 箇条書きの「1)」の閉じ括弧は、出典の開き括弧と相殺しない
  assert.equal(out('1) かごの構造を定めています（建築基準法施行令 第百二十九条の四）。'), '1) かごの構造を定めています[1]。');
  // 出典の並びが太字でも、名前を残さず番号だけにする（太字の印をはさむ括弧は、今までどおり残る）
  assert.equal(out('定めています（**建築基準法施行令 第百二十九条の三、建築基準法施行令 第百二十九条の四**）。'), '定めています（**[1][2]**）。');
  // 括弧の中でも、文の一部として書かれた法令名と条文は残す
  assert.equal(out('適用する条文を確認してください（根拠は建築基準法施行令 第百二十九条の四）。'),
    '適用する条文を確認してください（根拠は建築基準法施行令 第百二十九条の四[1]）。');
});

test('条文を持たない資料（法令以外）は、同じ名前が複数あっても今までどおり先に渡した資料', () => {
  const targets = [
    { names: ['GM-01-05-D.pdf'], href: '/doc?first' },
    { names: ['GM-01-05-D.pdf'], href: '/doc?second' },
  ];
  assert.equal(linkCitedNames('GM-01-05-D.pdf を参照', targets), '[GM-01-05-D.pdf](</doc?first>) を参照');
});

test('番号の印: 同じ法令名の資料が複数あるとき、本文に書かれた条文の資料の番号にする', () => {
  const { markdown, cited } = numberCitedNames('建築基準法施行令 第129条の4 が根拠。建築基準法施行令 第百二十九条の三 も確認。建築基準法施行令は政令です。', TWO_ARTICLES);
  assert.equal(markdown, `建築基準法施行令[1](<${LAW_URL}#Mp-At_129_4> "建築基準法施行令") 第129条の4 が根拠。`
    + `建築基準法施行令[2](<${LAW_URL}#Mp-At_129_3> "建築基準法施行令") 第百二十九条の三 も確認。${LAW_TOP}は政令です。`);
  assert.deepEqual(cited, [
    { targetIndex: 1, number: 1, pages: [] },
    { targetIndex: 0, number: 2, pages: [] },
  ]);
  // 条文を決められない名前は、番号を付けず（番号は一覧の 1 行を指すため）、法令全体へのリンクにする
  assert.deepEqual(numberCitedNames('建築基準法施行令では、かごの構造を定めています。', TWO_ARTICLES),
    { markdown: `${LAW_TOP}では、かごの構造を定めています。`, cited: [], namesKept: 0 });
});

test('強調を挟む数字を結合せず、曖昧な条文は法令全体のリンクに留める', () => {
  const name = '建築基準法施行令';
  const base = lawArticle('第百二十九条', 'Mp-At_129');
  const branch = { ...ART_129_4, names: [name, name + ' 第129条の4'] };
  const long = lawArticle('第百二十九条の四十三', 'Mp-At_129_43');
  const targets = [base, branch, long];
  for (const rest of [' 第129条の4*3* を確認', ' 第129条の4**3件**', ' 第129条の4**３件**', ' 第129条の4**三件**', ' 第12**9**条']) {
    const input = name + rest;
    const expected = '[' + name + '](<' + LAW_URL + '>)' + rest;
    assert.equal(linkCitedNames(input, targets), expected, rest);
    const numbered = numberCitedNames(input, targets);
    assert.equal(numbered.markdown, expected, rest);
    assert.deepEqual(numbered.cited, [], rest);
  }
  for (const rest of [' 第129条**の4**', ' 第129条 の 4第1項']) {
    const input = name + rest;
    assert.match(linkCitedNames(input, targets), /#Mp-At_129_4>/u, rest);
    assert.equal(numberCitedNames(input, targets).cited[0]?.targetIndex, 1, rest);
  }
  // 括弧の中が強調で始まっても、数字の途中の印を見落とさない（第129条の43 へ当てない）
  for (const rest of ['（**第129条の4**3階以上）', '(*第129条の4*3階以上)']) {
    const input = name + rest;
    const expected = '[' + name + '](<' + LAW_URL + '>)' + rest;
    assert.equal(linkCitedNames(input, [branch, long]), expected, rest);
    const numbered = numberCitedNames(input, [branch, long]);
    assert.equal(numbered.markdown, expected, rest);
    assert.deepEqual(numbered.cited, [], rest);
  }
  // 括弧のすぐ内側に空白があっても同じ（返った資料が第129条の43 だけでも、その条文へ当てず、番号も付けない）
  for (const rest of ['( **第129条の4**3階以上)', '（　**第129条の4**3階以上）']) {
    for (const returned of [[long], [branch, long]]) {
      const input = name + rest;
      const expected = '[' + name + '](<' + LAW_URL + '>)' + rest;
      assert.equal(linkCitedNames(input, returned), expected, rest);
      const numbered = numberCitedNames(input, returned);
      assert.equal(numbered.markdown, expected, rest);
      assert.deepEqual(numbered.cited, [], rest);
    }
  }
  // 括弧の中の条文を丸ごと強調しただけなら、今までどおりその条文へ
  assert.match(linkCitedNames(name + '（**第129条の4**）', [branch, long]), /#Mp-At_129_4>/u);
  // 空白で始まる注記の読み方は変えない（注記を飛ばして、後ろに書かれた条文へ）
  for (const note of ['（　第129条の3は適用外）', '（　第129条の3**2件**は適用外）']) {
    for (const article of ['第129条の4', '第129の**4**条']) {
      const noted = name + note + article + 'を参照。';
      assert.match(linkCitedNames(noted, TWO_ARTICLES), /#Mp-At_129_4>/u, note + article);
      assert.equal(numberCitedNames(noted, TWO_ARTICLES).cited[0]?.targetIndex, 1, note + article);
    }
    // 注記の後ろの条文が強調の印で割れていても（「附**則第1条**」）、その条文で決める
    const supplementary = { names: ['昭和二十五年政令第三百三十八号 附則第1条', name], href: LAW_URL, provision: '附則第1条' };
    const cited = numberCitedNames(name + note + '附**則第1条**を参照。', [ART_129_3, supplementary]).cited;
    assert.equal(cited[0]?.targetIndex, 1, note);
  }
  const input = name + ' 第129条の4**3件**';
  assert.equal(linkCitedNames(input, [{ ...branch, names: [name + ' 第129条の4'] }]), input);
  assert.deepEqual(numberCitedNames(input, [{ ...branch, names: [name + ' 第129条の4'] }]).cited, []);
});
