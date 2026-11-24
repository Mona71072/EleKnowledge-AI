// 回答の出典の「形」を数える検査（内容の正しさは見ない）。
// 生成の指示・モデル・出典の付け方を変えたときに、前後で同じ質問の回答を比べるために使う。
//
// 使い方:
//   node frontend/scripts/citation-format-check.mjs <回答の JSON を置いたフォルダ> [--json <結果の出力先>]
//
// 入力は POST /rag/query の応答の本体（content・responseType・sourceDocuments・pageCandidates）を
// 1 件 1 ファイルで置いたもの。回答には資料の内容が入るので、Git 管理下に置かない
// （集め方は scripts/eval/collect_rag_answers.py）。
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { numberCitedNames } from '../src/lib/citation-links.mjs';

const MARKER = /\[(\d+)\]\(<[^>\n]*>(?: "([^"\n]*)")?\)/gu;
// 印にならずに残った資料名らしい文字（拡張子つきのファイル名）
const FILE_LIKE = /[^\s（(、・:：「」）)*]+\.(?:pdf|docx?|xlsx?|pptx?)/giu;
// 印の外に残ったページ表記
const LOOSE_PAGE = /(?<![\w.])[pP]\.[ ]?\d{1,4}/gu;

const uniqueBy = (items, keyOf) => {
  const seen = new Set();
  return items.filter((item) => {
    const key = keyOf(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * 回答 1 件の出典の形を数える。
 * @param {{content?: string, responseType?: string, sourceDocuments?: Array<object>, pageCandidates?: Array<object>}} answer
 * @returns {{
 *   responseType: string, answered: boolean, documents: number, citedDocuments: number, marks: number,
 *   marksWithPage: number, namesKept: number, unlinkedNames: string[], unknownPages: string[], loosePages: number,
 *   noCitation: boolean, length: number, lengthNumbered: number,
 * }}
 *   - unlinkedNames: 本文にあるのに、返した資料のどれにも当たらなかったファイル名
 *   - unknownPages: 返した資料に無いページを指した出典（「資料名 p.N」）
 *   - loosePages: 印の外に残ったページ表記の数
 */
export function checkAnswer(answer) {
  const content = typeof answer?.content === 'string' ? answer.content : '';
  const responseType = answer?.responseType || 'unknown';
  const docs = uniqueBy(Array.isArray(answer?.sourceDocuments) ? answer.sourceDocuments : [], (doc) => doc.sourceUri || doc.documentName);
  // 資料ごとの「返したページ」。参考資料（チャンクごとに 1 行）と候補の両方から集める
  const knownPages = new Map();
  for (const item of [...(answer?.sourceDocuments || []), ...(answer?.pageCandidates || [])]) {
    const key = item?.sourceUri || item?.documentName;
    if (!key || typeof item.pageNumber !== 'number') continue;
    if (!knownPages.has(key)) knownPages.set(key, new Set());
    knownPages.get(key).add(item.pageNumber);
  }
  const targets = docs.map((doc) => ({
    names: [doc.documentName, doc.title],
    // 検査用の飛び先（アプリ内パスの形。リンクの部品は http / https 以外のスキームを通さない）
    href: '/doc-check/top',
    pageHref: (page) => `/doc-check/page/${page}`,
  }));
  const { markdown, cited, namesKept } = numberCitedNames(content, targets);
  const marks = [...markdown.matchAll(MARKER)];
  // 当たった資料名（残した名前を含む）を先に消してから、当たらなかったファイル名を探す。
  // 名前に空白や「・」を含む資料の切れ端を、当たらなかった名前と数えないため
  const knownNames = docs.flatMap((doc) => [doc.documentName, doc.title])
    .filter((name) => typeof name === 'string' && name.length >= 4)
    .flatMap((name) => [name, name.replace(/\.(pdf|docx?|xlsx?|pptx?)$/iu, '')])
    .sort((left, right) => right.length - left.length);
  let stripped = markdown.replace(MARKER, ' ');
  for (const name of knownNames) stripped = stripped.split(name).join(' ');
  const unknownPages = [];
  for (const entry of cited) {
    const doc = docs[entry.targetIndex];
    const pages = knownPages.get(doc.sourceUri || doc.documentName);
    // 資料がページを持たない（ページ不明の資料）ときは判定しない
    if (!pages || pages.size === 0) continue;
    for (const page of entry.pages) if (!pages.has(page)) unknownPages.push(`${doc.documentName} p.${page}`);
  }
  const unlinkedNames = [...new Set(stripped.match(FILE_LIKE) || [])];
  return {
    responseType,
    answered: responseType === 'pages',
    documents: docs.length,
    citedDocuments: cited.length,
    marks: marks.length,
    marksWithPage: marks.filter((mark) => /doc-check[/]page[/]/u.test(mark[0])).length,
    namesKept,
    unlinkedNames,
    unknownPages,
    loosePages: (stripped.match(LOOSE_PAGE) || []).length,
    noCitation: responseType === 'pages' && marks.length === 0,
    length: content.length,
    lengthNumbered: markdown.replace(MARKER, '[$1]').length,
  };
}

/**
 * 複数の回答の結果をまとめる。
 * @param {Array<ReturnType<typeof checkAnswer>>} results
 */
export function summarize(results) {
  const answered = results.filter((result) => result.answered);
  const sum = (items, pick) => items.reduce((total, item) => total + pick(item), 0);
  const rate = (count, total) => (total === 0 ? 0 : Math.round((count / total) * 1000) / 10);
  return {
    answers: results.length,
    answered: answered.length,
    notAnswered: results.length - answered.length,
    noCitation: answered.filter((result) => result.noCitation).length,
    noCitationRate: rate(answered.filter((result) => result.noCitation).length, answered.length),
    marks: sum(answered, (result) => result.marks),
    marksWithPageRate: rate(sum(answered, (result) => result.marksWithPage), sum(answered, (result) => result.marks)),
    unlinkedNames: sum(answered, (result) => result.unlinkedNames.length),
    answersWithUnlinkedNames: answered.filter((result) => result.unlinkedNames.length > 0).length,
    unknownPages: sum(answered, (result) => result.unknownPages.length),
    loosePages: sum(answered, (result) => result.loosePages),
    citedDocumentsPerAnswer: answered.length ? Math.round((sum(answered, (result) => result.citedDocuments) / answered.length) * 10) / 10 : 0,
    averageLength: answered.length ? Math.round(sum(answered, (result) => result.length) / answered.length) : 0,
    averageLengthNumbered: answered.length ? Math.round(sum(answered, (result) => result.lengthNumbered) / answered.length) : 0,
  };
}

function main(argv) {
  const dir = argv[0];
  if (!dir) {
    process.stderr.write('使い方: node frontend/scripts/citation-format-check.mjs <回答の JSON を置いたフォルダ> [--json <出力先>]\n');
    process.exit(2);
  }
  const jsonOut = argv.includes('--json') ? argv[argv.indexOf('--json') + 1] : undefined;
  const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  const rows = files.map((name) => {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    // 集めたファイルは { id, question, kind, answer } の形。応答の本体だけのファイルも受ける
    const answer = parsed.answer || parsed;
    return { file: name, id: parsed.id || name.replace(/\.json$/u, ''), kind: parsed.kind || '', ...checkAnswer(answer) };
  });
  const summary = summarize(rows);
  const lines = rows.map((row) => [
    row.id.padEnd(10), row.responseType.padEnd(10), `資料 ${String(row.documents).padStart(2)}`, `引いた資料 ${String(row.citedDocuments).padStart(2)}`,
    `印 ${String(row.marks).padStart(2)}（ページつき ${String(row.marksWithPage).padStart(2)}）`, `当たらない名前 ${row.unlinkedNames.length}`,
    `無いページ ${row.unknownPages.length}`, `残ったページ表記 ${row.loosePages}`, row.noCitation ? '★出典なし' : '',
  ].join(' | '));
  process.stdout.write(`${lines.join('\n')}\n\n${JSON.stringify(summary, null, 2)}\n`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ summary, rows }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv.slice(2));
