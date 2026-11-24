// 回答と根拠の並び・文言（完成イメージの段階 1b。design-2026-11-17-target-experience.md §2.3）。
// 既定はオフ。NEXT_PUBLIC_ANSWER_FIRST=on のときだけ、回答を先に出し、百分率と「低信頼」を出さない。

/**
 * 環境変数の値から、回答を先に出す表示を使うかを決める。
 * @param {unknown} value NEXT_PUBLIC_ANSWER_FIRST の値
 * @returns {boolean}
 */
export function isAnswerFirstEnabled(value) {
  return value === 'on';
}

function hasWeakCandidate(candidates) {
  return Array.isArray(candidates) && candidates.some((c) => Boolean(c && c.lowConfidence));
}

/**
 * 候補の一覧を「注意」の色で出すか（見つからない、または関連の弱い候補を含む）。
 * @param {unknown} responseType
 * @param {unknown} candidates
 * @returns {boolean}
 */
export function isCautionEvidence(responseType, candidates) {
  return responseType === 'not_found' || hasWeakCandidate(candidates);
}

/**
 * 候補の一覧の見出し。
 * @param {unknown} responseType
 * @param {unknown} candidates
 * @param {boolean} answerFirst
 * @returns {string}
 */
export function evidenceHeading(responseType, candidates, answerFirst) {
  if (!answerFirst) {
    return isCautionEvidence(responseType, candidates) ? '参考候補（低信頼）' : '該当頁候補';
  }
  // 見つからない時と聞き返しは「根拠」と呼ばない（答えを確認できていない・まだ答えていないため）
  if (responseType === 'not_found') return '近そうな資料（答えは確認できていません）';
  if (responseType === 'clarify') return '関係しそうな資料';
  return '根拠';
}

/**
 * 候補 1 件の補足（資料の種類・ページ・関連の強さ）。
 * 回答を先に出す表示では百分率を出さず、弱い候補だけ「関連は弱い」と出す。
 * @param {{category?: string, pageNumber?: unknown, relevance?: unknown, lowConfidence?: boolean}} candidate
 * @param {boolean} answerFirst
 * @returns {string}
 */
export function candidateMeta(candidate, answerFirst) {
  const c = candidate || {};
  const parts = [];
  if (c.category) parts.push(c.category);
  parts.push(typeof c.pageNumber === 'number' ? `p.${c.pageNumber}` : 'ページ不明');
  if (answerFirst) {
    if (c.lowConfidence) parts.push('関連は弱い');
  } else {
    if (typeof c.relevance === 'number') parts.push(`${Math.round(c.relevance * 100)}%`);
    if (c.lowConfidence) parts.push('低信頼');
  }
  return parts.join(' · ');
}

/**
 * 資料の候補（該当ページ）の一覧を、参考資料とは別に出すか。
 * 回答を先に出す表示では、通常の回答には出さない（itai 判断 2026-11-19）。本文の資料名のリンクと
 * 最後の参考資料で足りるため。見つからない時と聞き返しは、参考資料が無いので出す。
 * @param {unknown} responseType
 * @param {boolean} answerFirst
 * @returns {boolean}
 */
export function showsCandidateList(responseType, answerFirst) {
  if (!answerFirst) return true;
  return responseType === 'not_found' || responseType === 'clarify';
}

/**
 * 参考資料の行から開くページ。候補に同じ資料があればその先頭（順位が上）のページ、
 * 無ければ資料が持つページ。どちらも無ければ undefined（資料の先頭を開く）。
 * @param {{sourceUri?: string, pageNumber?: unknown}} doc
 * @param {unknown} candidates
 * @returns {number | undefined}
 */
export function pageForDocument(doc, candidates) {
  if (Array.isArray(candidates)) {
    const hit = candidates.find((c) => c && c.sourceUri === doc.sourceUri && typeof c.pageNumber === 'number');
    if (hit) return hit.pageNumber;
  }
  return typeof doc.pageNumber === 'number' ? doc.pageNumber : undefined;
}

const MAX_PAGES_PER_DOCUMENT = 4;

/**
 * 参考資料の行に出すページの一覧。候補にある同じ資料のページを、順位の順に重複なく並べる
 * （通常モードは 1 資料から最大 4 件を使うので、最大 4 つ）。候補に無ければ資料が持つページ。
 * @param {{sourceUri?: string, pageNumber?: unknown}} doc
 * @param {unknown} candidates
 * @returns {number[]}
 */
export function pagesForDocument(doc, candidates) {
  const pages = [];
  if (Array.isArray(candidates)) {
    for (const c of candidates) {
      if (c && c.sourceUri === doc.sourceUri && typeof c.pageNumber === 'number' && !pages.includes(c.pageNumber)) {
        pages.push(c.pageNumber);
      }
    }
  }
  if (pages.length === 0 && typeof doc.pageNumber === 'number') pages.push(doc.pageNumber);
  return pages.slice(0, MAX_PAGES_PER_DOCUMENT);
}

/**
 * 参考資料の一覧に、本文の番号を付けて並べ直す。
 * 本文で引いた資料（番号つき）を番号順に先頭へ、引いていない資料はもとの順で後ろへ置く。
 * ページは、本文に書かれたページを先に、検索で当たったページを後に、重複なく並べる（最大 6）。
 * @template T
 * @param {T[]} docs 一覧に出す資料
 * @param {(doc: T) => string} keyOf 資料を見分ける値（本文の番号を振ったときと同じもの）
 * @param {Array<{key: string, number: number, pages: number[]}>} cited 本文の番号（資料ごと）
 * @returns {Array<T & {citeNumber?: number, pages?: number[]}>}
 */
export function orderDocsByCitation(docs, keyOf, cited) {
  if (!Array.isArray(cited) || cited.length === 0) return docs;
  const byKey = new Map(cited.map((entry) => [entry.key, entry]));
  const numbered = [];
  const rest = [];
  for (const doc of docs) {
    const entry = byKey.get(keyOf(doc));
    if (!entry) {
      rest.push(doc);
      continue;
    }
    const pages = [...entry.pages];
    for (const page of doc.pages || []) if (!pages.includes(page)) pages.push(page);
    numbered.push({ ...doc, citeNumber: entry.number, pages: pages.slice(0, 6) });
  }
  numbered.sort((left, right) => left.citeNumber - right.citeNumber);
  return [...numbered, ...rest];
}

/**
 * 参考資料の 1 行に出す名前。法令は「法令名【法令番号 条】」、資料は「題【ファイル名】」。
 * @param {{documentName: string, title?: string, lawCitation?: {lawTitle: string, lawNumber: string, provisionReference?: string}}} doc
 * @returns {string}
 */
export function sourceDocumentLabel(doc) {
  if (doc.lawCitation) {
    const law = doc.lawCitation;
    return `${law.lawTitle}【${law.lawNumber} ${law.provisionReference || ''}】`;
  }
  return doc.title ? `${doc.title}【${doc.documentName}】` : `【${doc.documentName}】`;
}

/**
 * 参考資料の一覧に出す関連の強さ。回答を先に出す表示では出さない（null）。
 * @param {unknown} relevance
 * @param {boolean} answerFirst
 * @returns {string | null}
 */
export function relevanceBadge(relevance, answerFirst) {
  if (answerFirst || typeof relevance !== 'number') return null;
  return `${(relevance * 100).toFixed(0)}%`;
}

/**
 * 参考資料の一覧から、「根拠」に出した資料を除く（同じ資料を二度出さない）。
 * 回答を先に出す表示のときだけ除く。資料は sourceUri で突き合わせる。
 * @template T
 * @param {T[]} docs 参考資料（sourceUri を持つ）
 * @param {unknown} candidates 「根拠」に出す候補
 * @param {boolean} answerFirst
 * @returns {T[]}
 */
export function docsNotInEvidence(docs, candidates, answerFirst) {
  if (!answerFirst || !Array.isArray(candidates) || candidates.length === 0) return docs;
  const shown = new Set(candidates.map((c) => c && c.sourceUri).filter(Boolean));
  return docs.filter((d) => !shown.has(d && d.sourceUri));
}

/**
 * 「根拠」を出してよいか。回答を先に出す表示では、本文を出し終えるまで出さない
 * （本文が伸びるたびに一覧が下へ動くのを避ける）。
 * @param {{isStreaming: boolean, shownLength: number, fullLength: number}} state
 * @returns {boolean}
 */
export function isAnswerSettled(state) {
  return !state.isStreaming || state.shownLength >= state.fullLength;
}

// 定型文の先頭。新しい文言（汎用の言い方。2026-11-19）と、配備が済むまで返ってくる・履歴に残っている古い文言の両方を受ける
const STANDARD_NOT_FOUND_LEADS = ['条件に合う資料が十分に見つかりませんでした', '条件に合う頁が十分に見つかりませんでした'];

/**
 * 見つからない時のサーバーの定型文か（lambda/rag/rag-function の build_not_found_content）。
 * 回答を先に出す表示では、同じ趣旨の見出しを画面が出すので、定型文のときは本文を出さない。
 * 法令の文言や、定型文でない本文は出す（隠すと情報が減るため）。
 * @param {unknown} content
 * @returns {boolean}
 */
export function isStandardNotFoundText(content) {
  return typeof content === 'string' && STANDARD_NOT_FOUND_LEADS.some((lead) => content.includes(lead));
}

/**
 * 「機種」のチップの文言。質問から読み取った機種は、そう分かるように出す
 * （回答を先に出す表示のときだけ。design-2026-11-17-target-experience.md §2.3）。
 * @param {string} label 機種の表示名
 * @param {boolean} fromQuestion 質問から読み取って入れた機種か
 * @param {boolean} answerFirst
 * @returns {string}
 */
export function modelChipLabel(label, fromQuestion, answerFirst) {
  if (!answerFirst) return label;
  return fromQuestion ? `機種: ${label}（質問から判断・変更する）` : `機種: ${label}`;
}

/**
 * 探した範囲の説明（いまの絞り込みから作る）。
 * @param {{model?: string, categoryCount?: number, isLawMode?: boolean}} filters
 * @returns {string}
 */
export function searchedScopeText(filters) {
  const f = filters || {};
  if (f.isLawMode) return '法令';
  const parts = [];
  if (f.model) parts.push(`機種: ${f.model}`);
  if (typeof f.categoryCount === 'number' && f.categoryCount > 0) parts.push(`資料の種類: ${f.categoryCount} 種に絞り込み`);
  return parts.length ? parts.join('／') : '絞り込みなし（入っている資料の全部）';
}

/**
 * ある回答の直前の、利用者の質問。
 * @param {Array<{role?: string, content?: string}>} messages
 * @param {number} index 回答の位置
 * @returns {string}
 */
export function questionBefore(messages, index) {
  if (!Array.isArray(messages)) return '';
  for (let i = Math.min(index, messages.length) - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === 'user') return typeof m.content === 'string' ? m.content.trim() : '';
  }
  return '';
}

const REQUEST_QUESTION_MAX = 300;

/**
 * 資料の依頼の下書き（要望の送信画面に入れる。利用者が書き足してから送る）。
 * 質問は長すぎるときに切る。
 * @param {string} question
 * @returns {string}
 */
export function documentRequestDraft(question) {
  const q = typeof question === 'string' ? question.trim() : '';
  const shown = q.length > REQUEST_QUESTION_MAX ? `${q.slice(0, REQUEST_QUESTION_MAX)}…` : q;
  return `【資料の依頼】\n質問: ${shown}\n入れてほしい資料（名前や番号が分かれば）: `;
}

/**
 * 見つからない時の案内文。
 * @param {boolean} answerFirst
 * @returns {string}
 */
export function notFoundNotice(answerFirst) {
  return answerFirst
    ? 'この質問に答えられる資料は見つかりませんでした'
    : '検索が弱いため断定回答はしていません';
}

/**
 * 最初の画面（質問がまだない状態）の見出しと説明。
 * 法令モードとオフのときは今の文言のまま。オンの通常モードだけ新しい文言にする。
 * @param {boolean} answerFirst
 * @param {boolean} isLawMode
 * @returns {{heading: string, description: string}}
 */
export function emptyStateText(answerFirst, isLawMode) {
  if (isLawMode) {
    return {
      heading: 'どの法令をお調べしますか？',
      description: '現行法令を検索し、根拠条文とe-Gov原文へのリンクを表示します。',
    };
  }
  if (answerFirst) {
    return {
      heading: '何を調べますか',
      description:
        '困りごとをそのまま入力してください。資料を探し、参考資料のページと一緒に答えます。最終の確認と判断はご自身でお願いします。',
    };
  }
  return {
    heading: '何をお調べしますか？',
    description: '技術資料を検索し、参考資料（根拠）つきで回答します',
  };
}

/**
 * 参考資料の行に出す資料の種類（1 つだけ）。
 * KB の category は、1 つの資料に 2 つ付くことがある（例: 「据付ノート」と「据付ノート(LINKs手配資料)」）。
 * 並べて出すと読みにくいので、ほかの値の頭になっている短いほう（大きい分類）を出す。無ければ先頭（itai 2026-11-19）。
 *
 * @param {unknown} category 文字列、または文字列の配列
 * @returns {string}
 */
export function primaryCategory(category) {
  if (typeof category === 'string') return category.trim();
  if (!Array.isArray(category)) return '';
  const values = category.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
  if (values.length === 0) return '';
  const base = values.find((value) => values.every((other) => other.startsWith(value)));
  return base || values[0];
}
