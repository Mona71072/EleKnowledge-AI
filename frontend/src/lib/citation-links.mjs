// 回答本文に書かれた資料名・カード名を、その回答で実際に返した資料・カードへのリンクにする（2026-11-12 itai 決定）。
// 番号（E1・技1 など）を見せずに引用を辿れるようにする。リンクにするのは、呼び出し側が渡した一覧にある名前だけで、
// モデルが書いた未知の名前は文字のまま残す（誤ったリンクを作らない）。

const CODE_SEGMENT = /(```[\s\S]*?```|`[^`\n]*`)/u;
// 既存の Markdown リンク・画像（[..](..) / ![..](..)）は触らない。
const EXISTING_LINK = /(!?\[[^\]\n]*\]\([^)\n]*\))/u;
const WORD_CHAR = /[0-9A-Za-z_]/u;
const MIN_NAME_LENGTH = 4;
const MAX_TARGETS = 50;
// 資料名の直後のページ表記（「TI-1158.pdf p.3」「TI-1158 P.12」）。括弧つき（「TI-1158.pdf（p.3）」「TI-1158.pdf (p.3)」）も受ける。
// 本文に書かれたページと、リンクが開くページを食い違わせないため。
const PAGE_SUFFIX = String.raw`(?:[ \u3000]?(?:[pP]\.[ ]?([1-9][0-9]{0,3})|[（(][pP]\.[ ]?([1-9][0-9]{0,3})[）)]))?`;
// 同じ資料の続きのページ（「TI-1158.pdf p.3, p.10」「…p.4・p.20・p.22」）。実際の回答に出る書き方（2026-11-19 rag-itai で確認）。
const FOLLOWING_PAGES = String.raw`((?:[ ]?[,、・][ ]?[pP]\.[ ]?[1-9][0-9]{0,3})+)?`;
const FOLLOWING_PAGE = /([pP]\.[ ]?)([1-9][0-9]{0,3})/gu;
const MAX_PAGE = 9999;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function usableName(name) {
  return typeof name === 'string' && name.trim().length >= MIN_NAME_LENGTH && !/[[\]()\n`]/u.test(name);
}

/** 拡張子付きの資料名は、拡張子なしの書き方（例: TI-1158）でも当てる。 */
function nameVariants(name) {
  const trimmed = name.trim();
  const withoutExtension = trimmed.replace(/\.(pdf|docx?|xlsx?|pptx?)$/iu, '');
  return withoutExtension !== trimmed && withoutExtension.length >= MIN_NAME_LENGTH ? [trimmed, withoutExtension] : [trimmed];
}

// SECURITY: スキーム付きの URL は http: / https: だけ通す（javascript: / data: などはリンクにしない）。アプリ内パスは通す。
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/u;

function safeHref(href) {
  if (typeof href !== 'string' || !href || /[<>\s]/u.test(href)) return undefined;
  const scheme = SCHEME.exec(href)?.[1].toLowerCase();
  return scheme && scheme !== 'http' && scheme !== 'https' ? undefined : href;
}

// 同じ名前の資料が複数あるとき（同じ法令の別の条文。法令名が同じになる）に、本文の条文の表記で当てる相手を決める。
// 法令は条文ごとに 1 件の資料で、リンクも条文の位置まで付く。法令名だけで当てると、本文と違う条文を開いてしまう。
const KANJI_DIGITS = '〇一二三四五六七八九';
const KANJI_UNITS = { 十: 10, 百: 100, 千: 1000 };
const KANJI_NUMBER = /[〇一二三四五六七八九十百千]+/gu;
const FULL_WIDTH_DIGIT = /[０-９]/gu;
// 以下は、数字をそろえた後の表記に当てる。
// 条文の書き出し。本則の「第129条の4」と、附則の「附則第1条」、条の無い「附則」「別表」
const PROVISION_HEAD = /^(?:附則|別表|第\d+条)/u;
// 資料名そのものが条文で終わる形（法令番号＋条文）
const ARTICLE_TAIL = /第\d+条(?:の\d+)*$/u;
// 条文の番号がまだ続く形（「第129条の4」の後ろの「0」、「第129条」の後ろの「の4」「 の4」）。「の一部」は番号の続きではない
const ARTICLE_CONTINUES = /^(?:\d|[ 　]*の\d+(?!部))/u;
// 条文で終わる資料名の末尾の「の＋数字」が、枝番ではなく数量や項の番号だった形（「…第129条の3」の後ろに「つ・項・号・件」）
const BRANCH_TAIL = /の\d+$/u;
const COUNT_FOLLOWS = /^[つ項号件]/u;
// 別の法令の名前の頭に当たった形（「建築基準法」の資料が、本文の「建築基準法施行令」に当たる。
// 「建築基準法施行令の一部を改正する政令」は、改正する側の別の法令。「…の一部を改正する必要がある」のような普通の文は当てはめない）
// 種類の前に役所の名前が付く形（内閣府令・総理府令・国土交通省令・国家公安委員会規則）も含める。役所の名前は漢字だけに限る
// （「…の一部を改正する際は政令を確認」のような普通の文を、法令の名前と読まないため）
const LAW_NAME_CONTINUES = /^(?:施行(?:令|規則|細則)|の一部を改正する(?:等の)?(?:法律|政令|(?:内閣|総理)?府令|(?:[一-龠々]{2,5})?省令|(?:[一-龠々]{2,8}委員会)?規則|命令|告示|条例))/u;
// 資料名そのものが条文で終わる名前が、枝番の続く別の条文の頭に当たったときの印。呼び出し側は、その頭にある短い名前（法令名）で決め直す
const SHORTER_NAME = Symbol('shorter-name');
// 資料名と条文の間に入る文字（空白・区切り・「の」）と、法令番号などの括弧書き
const BEFORE_ARTICLE = /^[ 　:：・]*の?[ 　]*/u;
const PAREN_NOTE = /^[（(]([^（()）\n]{1,40})[）)][ 　]*/u;
// 取り込みの処理が作る附則の枝番の形（「附則第2の3条」）。本文の書き方（「附則第2条の3」）にそろえる
const BRANCH_BEFORE_ARTICLE = /第(\d+)((?:の\d+)+)条/gu;
// 強調の印は、比べる前にすべて取る。条文の途中や括弧の中に印があっても（「**第129条**の4」）、別の条文に当てないため。
// 条文のすぐ後ろに強調された数字が続くと番号の続きに見えるが、そのときはリンクにしない側に倒れる
const EMPHASIS_MARK = /\*+/gu;
// 数字の間に強調があるときは、印を消して別の条文番号に結合しない。
const MARKED_ARTICLE = /^(?:附則[ 　*]*)?第[\d*]+条(?:[ 　*]*の[ 　*]*[\d*]+)*/u;
const SPLIT_ARTICLE_NUMBER = /\d\*+\d/u;
const LOOKAHEAD_LENGTH = 120;

function kanjiToNumber(run) {
  // 「一二九」のように位取りの字が無い書き方は、そのまま数字を並べる
  if (!/[十百千]/u.test(run)) return [...run].map((ch) => KANJI_DIGITS.indexOf(ch)).join('');
  let total = 0;
  let current = 0;
  for (const ch of run) {
    const unit = KANJI_UNITS[ch];
    if (unit) {
      total += (current || 1) * unit;
      current = 0;
    } else {
      current = KANJI_DIGITS.indexOf(ch);
    }
  }
  return String(total + current);
}

/** 数字の書き方をそろえる（漢数字・全角数字を半角数字にし、枝番を条の後ろに置く）。「第百二十九条の四」→「第129条の4」 */
function normalizeNumbers(text) {
  return text
    .replace(FULL_WIDTH_DIGIT, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(KANJI_NUMBER, kanjiToNumber)
    .replace(BRANCH_BEFORE_ARTICLE, '第$1条$2');
}

/** 資料の条文・資料名を、比べられる形にそろえる（数字をそろえ、空白を取る）。 */
function normalizeProvision(text) {
  return normalizeNumbers(text).replace(/[ 　]/gu, '');
}

/**
 * 条文の枝番の「の」と数字の間に入った空白だけを取る（多段枝番と条文名の直後も含む）。
 * 「の」＋数字のすぐ後ろが「つ・項・号・件」のときは、枝番ではなく数量や項の番号（「第129条の3つの要件」「第129条 の 4項」）なので、
 * 「の」と数字の間を空けて枝番と読ませない（枝番つきの条文に当てる側と、枝番の無い条文を外す側の両方がこの形で比べる）。
 */
function normalizeBranchSpacing(text) {
  return text
    .replace(/([条\d])[ 　]*の[ 　]*(?=\d)/gu, '$1の')
    .replace(/^[ 　]*の[ 　]*(?=\d)/u, 'の')
    .replace(/の(?=\d+[つ項号件])/gu, 'の ');
}

/** 資料名の後ろの文字（太字の印を取ったもの）を、条文の表記と比べられる形で返す（「（昭和…号）第百二十九条の四 では」→「第129条の4 では」）。 */
function textAfterName(next) {
  let rest = next.replace(BEFORE_ARTICLE, '');
  const note = PAREN_NOTE.exec(rest);
  // 括弧の中身が条文そのもの（「（第129条の4）」）なら、開き括弧だけを飛ばす。条文かどうかは強調の印を取って見る
  // （「（**第129条の4**3階以上）」を注記として丸ごと飛ばすと、数字の途中の印を見落とす）
  const isProvision = note && PROVISION_HEAD.test(normalizeNumbers(note[1].replace(EMPHASIS_MARK, '')));
  rest = note && !isProvision ? rest.slice(note[0].length) : rest.replace(/^[（(]/u, '');
  return normalizeNumbers(rest);
}

/**
 * 条文を決められないときの行き先。候補がすべて同じ法令（条文の位置を外した URL が同じ）なら、その法令全体の URL を返す
 * （設計書 8.5「条文箇所を特定できないときは法令へのリンクまでに留める」と同じ考え方。itai 決定 2026-12-01）。
 * 「資料は 1 つに決まっていない」ので、番号の表示では番号を付けない。
 */
function lawTopOf(candidates) {
  const tops = new Set(candidates.map((candidate) => candidate.href.replace(/#.*$/u, '')));
  return tops.size === 1 ? { lawTop: [...tops][0] } : undefined;
}

/**
 * 同じ名前に当たる資料の中から、リンクにする相手を選ぶ。戻り値は、資料（条文まで決まった）、`{ lawTop }`（条文は決められないが
 * 法令は分かるので、法令全体の URL）、undefined（リンクにしない）、SHORTER_NAME（この名前は捨てて短い名前で決め直す）のどれか。
 * 別の条文へのリンクは作らない。
 * - 名前の後ろに「施行令」などが続くときは、別の法令の名前なのでリンクにしない。
 * - 条文（`provision`）を持つ資料が無い名前は、今までどおり先に渡された資料。
 * - 資料名そのものが条文で終わるときは、名前で相手が決まっている。枝番が続く別の条文のときは SHORTER_NAME。
 * - 名前の後ろに条文が書かれていれば、その条文の資料。返した資料に無い条文なら法令全体。
 * - 条文が書かれていなければ、資料が 1 件のときはその資料、複数あるときは法令全体。
 */
function pickTarget(candidates, name, whole, afterName) {
  const rawNext = whole.slice(afterName, afterName + LOOKAHEAD_LENGTH);
  const next = rawNext.replace(EMPHASIS_MARK, '');
  const normalizedNext = normalizeBranchSpacing(normalizeNumbers(next));
  if (LAW_NAME_CONTINUES.test(next)) return undefined;
  if (!candidates.some((candidate) => candidate.provision)) return candidates[0];
  // 資料が複数あるときは、URL がすべて同じ（附則の条文どうしなど。どれも法令全体の URL）ならその URL、違えば法令全体
  const onlyOneDestination = () => {
    if (candidates.length === 1) return candidates[0];
    const hrefs = new Set(candidates.map((candidate) => candidate.href));
    return hrefs.size === 1 ? { lawTop: candidates[0].href } : lawTopOf(candidates);
  };
  const normalizedName = normalizeProvision(name);
  const articleName = normalizedName.match(ARTICLE_TAIL)?.[0];
  const rawRest = rawNext.replace(/^[ 　*]*/u, '');
  // 数字の途中の印は、名前のすぐ後ろ（注記の括弧を飛ばした後ろ）の条文で見る。そこに条文が無い時は、括弧のすぐ内側
  // （空白と印の後ろ）を見る。括弧の内側が空白で始まると注記として丸ごと飛ばすので、飛ばす前の中身を見ておく
  // （「( **第129条の4**3階以上)」。注記の後ろに条文が書かれていれば、そちらで決まるので中身は見ない）
  const afterNote = textAfterName(rawRest).replace(/^[ 　*]*/u, '');
  const marked = articleName
    ? articleName + normalizeNumbers(rawNext)
    : PROVISION_HEAD.test(normalizeNumbers(afterNote.replace(EMPHASIS_MARK, ''))) // 条文があるかは、印を取ってそろえた文字で見る（「附**則第1条**」「第129の**4**条」）
      ? afterNote
      : normalizeNumbers(rawRest.replace(BEFORE_ARTICLE, '').replace(/^[（(]/u, '')).replace(/^[ 　*]*/u, '');
  if (SPLIT_ARTICLE_NUMBER.test(marked.match(MARKED_ARTICLE)?.[0] ?? '')) {
    // 条文まで含む名前に一致したときも、法令名で決め直す。法令を特定できなければリンクしない。
    return articleName ? SHORTER_NAME : lawTopOf(candidates);
  }
  if (articleName) {
    // 「法令名 第百二十九条の三」の名前が本文の「…第百二十九条の三つの要件」に当たった時は、短い名前（法令名）で決め直す
    if (BRANCH_TAIL.test(normalizedName) && COUNT_FOLLOWS.test(normalizedNext)) return SHORTER_NAME;
    return ARTICLE_CONTINUES.test(normalizedNext) ? SHORTER_NAME : onlyOneDestination();
  }
  const following = normalizeBranchSpacing(textAfterName(next));
  if (!PROVISION_HEAD.test(following)) return onlyOneDestination();
  let best;
  for (const candidate of candidates) {
    const { provision } = candidate;
    if (!provision || !following.startsWith(provision) || ARTICLE_CONTINUES.test(following.slice(provision.length))) continue;
    if (!best || provision.length > best.provision.length) best = candidate;
  }
  return best ?? lawTopOf(candidates);
}

/**
 * 本文の `offset` に当たった名前から、リンクにする相手を決める。戻り値は `{ name, target }`（`name` は実際に使う名前）か undefined。
 * 条文の途中までに当たった名前（「法令名 第百二十九条」が本文の「法令名 第百二十九条の十三の三」に当たった）は捨て、
 * その頭にある短い名前（法令名）で決め直す。短い名前が無ければリンクにしない。
 */
function resolveTarget(targetsByName, name, whole, offset) {
  let current = name;
  while (current) {
    const picked = pickTarget(targetsByName.get(current), current, whole, offset + current.length);
    if (picked !== SHORTER_NAME) return picked ? { name: current, target: picked } : undefined;
    const longer = current;
    current = [...targetsByName.keys()]
      .filter((key) => key.length < longer.length && longer.startsWith(key))
      .sort((left, right) => right.length - left.length)[0];
  }
  return undefined;
}

/** 名前 → その名前で当たる資料の一覧（渡された順）。`extra` は資料ごとに足す値。 */
function collectTargets(targets, extra = () => ({})) {
  const targetsByName = new Map();
  targets.slice(0, MAX_TARGETS).forEach((target, targetIndex) => {
    const href = safeHref(target?.href);
    if (!href) return;
    const pageHref = typeof target.pageHref === 'function' ? target.pageHref : undefined;
    const provision = typeof target.provision === 'string' ? normalizeProvision(target.provision) : '';
    for (const name of target.names || []) {
      if (!usableName(name)) continue;
      for (const variant of nameVariants(name)) {
        const list = targetsByName.get(variant) ?? [];
        if (list.some((entry) => entry.targetIndex === targetIndex)) continue;
        list.push({ href, pageHref, provision, targetIndex, ...extra(name) });
        targetsByName.set(variant, list);
      }
    }
  });
  return targetsByName;
}

/**
 * 回答本文の資料名を、返した資料へのリンクにする。
 * 資料名の直後に「p.N」があり、対象が `pageHref` を持つときは、そのページを開くリンクにする（「p.N」もリンクに含める）。
 * `pageHref` を持たない対象（法令の e-Gov URL など）は、ページ表記があっても `href` のまま。
 * 同じ名前の資料が複数あり、`provision`（条文。例「第百二十九条の四」）を持つときは、本文の条文の表記で相手を決める
 * （`pickTarget`。数字は漢数字・全角・半角のどれでも当たる）。
 *
 * @param {string} markdown
 * @param {ReadonlyArray<{names: ReadonlyArray<string|undefined|null>, href: string|undefined|null, pageHref?: (page: number) => string|undefined|null, provision?: string|null}>} targets
 * @returns {string}
 */
export function linkCitedNames(markdown, targets) {
  if (typeof markdown !== 'string' || !markdown || !Array.isArray(targets) || targets.length === 0) return markdown;
  const targetByName = collectTargets(targets);
  if (targetByName.size === 0) return markdown;
  const names = [...targetByName.keys()].sort((left, right) => right.length - left.length);
  const pattern = new RegExp(`(${names.map(escapeRegExp).join('|')})${PAGE_SUFFIX}${FOLLOWING_PAGES}`, 'gu');
  const linkText = (text) => text.replace(pattern, (whole_match, name, plainPage, bracketPage, following, offset, whole) => {
    const page = plainPage || bracketPage;
    // 続きのページは、最初のページがリンクになったときだけ扱う。match は「名前＋最初のページ」まで
    const match = following ? whole_match.slice(0, -following.length) : whole_match;
    const before = whole[offset - 1] ?? '';
    const afterName = whole[offset + name.length] ?? '';
    const after = whole[offset + match.length] ?? '';
    if (WORD_CHAR.test(name[0]) && WORD_CHAR.test(before)) return whole_match;
    if (WORD_CHAR.test(name.at(-1)) && WORD_CHAR.test(afterName)) return whole_match;
    const resolved = resolveTarget(targetByName, name, whole, offset);
    if (!resolved) return whole_match;
    const { target } = resolved;
    // 法令全体へのリンクと、短い名前で決め直したリンクは、名前だけをリンクにして残りを文字のまま置く
    if (target.lawTop || resolved.name !== name) {
      return `[${resolved.name}](<${target.lawTop ?? target.href}>)${whole_match.slice(resolved.name.length)}`;
    }
    const pageNumber = page ? Number(page) : undefined;
    const pageLink = pageNumber && pageNumber <= MAX_PAGE && !WORD_CHAR.test(after) && target.pageHref
      ? safeHref(target.pageHref(pageNumber))
      : undefined;
    if (pageLink) {
      const rest = (following || '').replace(FOLLOWING_PAGE, (text, _prefix, number) => {
        const href = Number(number) <= MAX_PAGE ? safeHref(target.pageHref(Number(number))) : undefined;
        return href ? `[${text}](<${href}>)` : text;
      });
      return `[${match}](<${pageLink}>)${rest}`;
    }
    return `[${name}](<${target.href}>)${whole_match.slice(name.length)}`;
  });
  return markdown.split(CODE_SEGMENT).map((part, index) => (
    index % 2 === 1 ? part : part.split(EXISTING_LINK).map((piece, pieceIndex) => (pieceIndex % 2 === 1 ? piece : linkText(piece))).join('')
  )).join('');
}

const QUOTES = /["\\<>]/gu;
// 同じ番号の印が続くとき（同じ資料の別ページを並べて挙げた場合）は、先頭の 1 つにまとめる。ページは一覧の行に出る。
const SAME_NUMBER_RUN = /(\[(\d+)\]\(<[^>\n]*>(?: "[^"\n]*")?\))(?:\[\2\]\(<[^>\n]*>(?: "[^"\n]*")?\))+/gu;
// 行の頭（箇条書きの印・太字の印のすぐ後ろを含む）。ここに来た資料名は文の主語か、資料そのものを挙げた行なので残す。
const LINE_HEAD = /(?:^|\n)[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\*\*)?$/u;
// 番号の印だけを囲む括弧（「（[1](<…>)、[2](<…>)）」）と、印どうしの区切りを取り除くための形。
// 区切りには「/」も含める（じっくり調べるの本文は、出典を「（A p.1 / B p.2）」と並べる）。
const MARKER = String.raw`\[\d+\]\(<[^>\n]*>(?: "[^"\n]*")?\)`;
const MARKERS_IN_PARENS = new RegExp(String.raw`[（(][ \u3000]*((?:${MARKER}[ \u3000]*[、,・/／]?[ \u3000]*)+)[）)]`, 'gu');
const MARKER_SEPARATOR = new RegExp(String.raw`(${MARKER})[ \u3000]*[、,・/／][ \u3000]*(?=\[\d+\]\(<)`, 'gu');

/**
 * 回答本文の資料名を、番号だけのリンクに置き換える（本文は「[1]」、資料名は回答の下の一覧に番号つきで出す）。
 * 番号は本文に出てきた順に 1 から振り、同じ資料は同じ番号にする。番号を決めるのはこの関数で、モデルではない
 * （モデルは資料のファイル名とページを書くだけ。存在しない番号が出ることはない）。
 *
 * - リンク先: 本文にページ（「名前 p.N」「名前（p.N）」）があればそのページ、無ければ `href`。
 * - 続きのページ（「名前 p.5, p.10」）は印を増やさず、`cited[].pages` に入れる（一覧の行にページとして出す）。
 * - 出典の位置（直後が文末・改行・閉じ括弧・「」・別の出典）にある資料名は、番号だけにする。
 *   印だけを囲む括弧と、印どうしの「、」「・」は取り除く（「…とされています（A p.2、B p.4）」→「…とされています[1][2]」）。
 * - 資料名が文の一部として使われているとき（「A p.1：…」「A は…」「A 内の…」）は、資料名を残して番号を添える
 *   （「A[1]：…」）。行の頭（箇条書きの先頭を含む）に来た資料名も残す（「- A p.81」→「- A[1]」）。
 *   同じ資料を別ページで並べて挙げたとき（「A p.110、A p.111」）は、印を 1 つにまとめる。番号だけだと、どの資料の話かが一覧を見ないと分からないため（itai 決定 2026-11-19）。ページの表記は印に任せて消す。
 * - リンクの title に「資料名 p.N」を入れる（番号だけでは分からないので、ポインターを乗せると読める）。
 * - 呼び出し側が渡した一覧にある名前だけを置き換える（`linkCitedNames` と同じ当て方。同じ名前の資料が複数あるときの決め方も同じ）。
 *
 * @param {string} markdown
 * @param {ReadonlyArray<{names: ReadonlyArray<string|undefined|null>, href: string|undefined|null, pageHref?: (page: number) => string|undefined|null, provision?: string|null}>} targets
 * @returns {{markdown: string, cited: Array<{targetIndex: number, number: number, pages: number[]}>, namesKept: number}}
 *   `namesKept` は、資料名を残して印を添えた回数（検査用）。
 *   `cited` は番号の順。`targetIndex` は `targets` の中の位置。`pages` は本文に書かれたページ（出てきた順・重複なし）。
 */
export function numberCitedNames(markdown, targets) {
  const empty = { markdown, cited: [], namesKept: 0 };
  if (typeof markdown !== 'string' || !markdown || !Array.isArray(targets) || targets.length === 0) return empty;
  const targetByName = collectTargets(targets, (name) => ({ label: nameVariants(name)[0] }));
  if (targetByName.size === 0) return empty;
  const names = [...targetByName.keys()].sort((left, right) => right.length - left.length);
  const alternatives = names.map(escapeRegExp).join('|');
  const pattern = new RegExp(`(${alternatives})${PAGE_SUFFIX}${FOLLOWING_PAGES}`, 'gu');
  // 出典の位置かどうかは、資料名（とページ）の直後で決める
  const sourceTail = new RegExp(String.raw`^[ 　]*(?:\*\*)?[ 　]*(?:$|[
）)。「]|[、,・/／][ 　]*(?:${alternatives}))`, 'u');
  const citedByTarget = new Map();
  let namesKept = 0;
  let lawTopLinked = false;
  const note = (target, page) => {
    let entry = citedByTarget.get(target.targetIndex);
    if (!entry) {
      entry = { targetIndex: target.targetIndex, number: citedByTarget.size + 1, pages: [] };
      citedByTarget.set(target.targetIndex, entry);
    }
    if (page && page <= MAX_PAGE && !entry.pages.includes(page)) entry.pages.push(page);
    return entry;
  };
  const numberText = (text) => text.replace(pattern, (wholeMatch, name, plainPage, bracketPage, following, offset, whole) => {
    const match = following ? wholeMatch.slice(0, -following.length) : wholeMatch;
    const before = whole[offset - 1] ?? '';
    const afterName = whole[offset + name.length] ?? '';
    const after = whole[offset + match.length] ?? '';
    if (WORD_CHAR.test(name[0]) && WORD_CHAR.test(before)) return wholeMatch;
    if (WORD_CHAR.test(name.at(-1)) && WORD_CHAR.test(afterName)) return wholeMatch;
    const resolved = resolveTarget(targetByName, name, whole, offset);
    if (!resolved) return wholeMatch;
    const { target } = resolved;
    // 条文を決められない法令名は、番号（一覧の 1 行＝1 つの条文を指す）を付けず、法令全体へのリンクにする
    if (target.lawTop) {
      lawTopLinked = true;
      return `[${resolved.name}](<${target.lawTop}>)${wholeMatch.slice(resolved.name.length)}`;
    }
    // 短い名前（法令名）で決め直したときは、名前を残して番号を添え、残りを文字のまま置く
    if (resolved.name !== name) {
      namesKept += 1;
      const entry = note(target, undefined);
      return `${resolved.name}[${entry.number}](<${target.href}> "${String(target.label).replace(QUOTES, '')}")${wholeMatch.slice(resolved.name.length)}`;
    }
    const pageText = plainPage || bracketPage;
    const pageNumber = pageText && !WORD_CHAR.test(after) ? Number(pageText) : undefined;
    const pageLink = pageNumber && pageNumber <= MAX_PAGE && target.pageHref ? safeHref(target.pageHref(pageNumber)) : undefined;
    const entry = note(target, pageLink ? pageNumber : undefined);
    // ページとして読めなかった表記（対象がページを開けない、後ろに文字が続く）は、文字のまま残す
    const rest = pageLink ? '' : match.slice(name.length);
    if (pageLink && following) {
      for (const found of following.matchAll(FOLLOWING_PAGE)) note(target, Number(found[2]));
    }
    const title = `${target.label}${pageLink ? ` p.${pageNumber}` : ''}`.replace(QUOTES, '');
    const marker = `[${entry.number}](<${pageLink || target.href}> "${title}")`;
    // 法令の名前（法令名・条文）は、文の一部として読まれることが多い。出典の並びの中（閉じていない括弧の中で、
    // すぐ前が開き括弧か出典どうしの区切り）にあるときだけ番号だけにする。「（根拠は…）」のように文が付くときは名前を残す
    const lineBefore = whole.slice(whole.lastIndexOf('\n', offset - 1) + 1, offset);
    // 開きの無い閉じ括弧（箇条書きの「1)」）は数えない
    let parenDepth = 0;
    for (const ch of lineBefore) {
      if (ch === '（' || ch === '(') parenDepth += 1;
      else if ((ch === '）' || ch === ')') && parenDepth > 0) parenDepth -= 1;
    }
    const insideParens = parenDepth > 0 && /[（(、,・/／][ 　]*(?:\*\*)?[ 　]*$/u.test(lineBefore);
    const isSourcePosition = sourceTail.test(whole.slice(offset + wholeMatch.length))
      && !LINE_HEAD.test(whole.slice(0, offset))
      && (!target.provision || insideParens);
    // ページを開けない対象の「 p.N」は文字のまま残るので、その場合は資料名も残す
    const keepName = !isSourcePosition || Boolean(rest);
    if (keepName) namesKept += 1;
    return `${keepName ? name : ''}${marker}${rest}${pageLink ? '' : following || ''}`;
  });
  const numbered = markdown.split(CODE_SEGMENT).map((part, index) => (
    index % 2 === 1 ? part : part.split(EXISTING_LINK).map((piece, pieceIndex) => (pieceIndex % 2 === 1 ? piece : numberText(piece))).join('')
  )).join('');
  // 番号を 1 つも付けていないときは、下の整形（番号の印のまわりの括弧・区切りを取る）をしない
  if (citedByTarget.size === 0) return lawTopLinked ? { markdown: numbered, cited: [], namesKept } : empty;
  const tidy = numbered
    .replace(MARKERS_IN_PARENS, (_all, inner) => inner.trim())
    .replace(MARKER_SEPARATOR, '$1')
    .replace(SAME_NUMBER_RUN, '$1');
  return { markdown: tidy, cited: [...citedByTarget.values()], namesKept };
}

/**
 * linkCitedNames が本文に作りうるリンク先の一覧。描画側が「この一覧にある href だけをリンクにする」ために使う。
 * 資料のリンク先に加えて、条文を持つ資料（法令）は、条文の位置を外した法令全体の URL（条文を決められないときの行き先）。
 *
 * @param {ReadonlyArray<{href: string|undefined|null, provision?: string|null}>} targets
 * @returns {Set<string>}
 */
export function citationLinkHrefs(targets) {
  const hrefs = new Set();
  for (const target of Array.isArray(targets) ? targets.slice(0, MAX_TARGETS) : []) {
    const href = safeHref(target?.href);
    if (!href) continue;
    hrefs.add(href);
    if (typeof target.provision === 'string' && target.provision) hrefs.add(href.replace(/#.*$/u, ''));
  }
  return hrefs;
}

/**
 * 法令の資料を本文に当てる名前の一覧（長い名前から当たる）。
 * 2 つ目の「法令名 条文」は、サーバーが API の引用から本文に足す出典の表記（legal-rag-design.md「条文の出典を API の引用で付ける」）と
 * 同じ文字列。サーバーがデータの表記のまま書くので、完全一致で条文に当たる。
 *
 * @param {string|undefined|null} documentName 法令番号＋条文
 * @param {string|undefined|null} lawTitle 法令名
 * @param {string|undefined|null} provision 条文（無いことがある）
 * @returns {Array<string|undefined|null>}
 */
export function lawCitationNames(documentName, lawTitle, provision) {
  return [documentName, lawTitle && provision ? `${lawTitle} ${provision}` : undefined, lawTitle];
}

/** 先輩チャットのカードへの、同じ画面内のアンカー。 */
export function knowhowCardAnchor(prefix, knowledgeId) {
  return `${prefix}-card-${String(knowledgeId).replace(/[^A-Za-z0-9-]/gu, '-')}`;
}
