// 管理画面の失敗一覧・要望一覧の「読み取りの上限で途中まで」の出し方。React 依存なし（node --test で検証）。
// どこが欠けているかは API の note が正本（日の境目か日の途中か・区切った期間など）。画面は固定の前置きだけを持つ。

export const INCOMPLETE_LEAD = '読み取り行数の上限に達したため、読み残しがある可能性があります。';

/**
 * incomplete=true の応答の note を、重複を除いて並べる。
 * @param {Array<{ incomplete?: boolean, note?: string | null } | null | undefined>} responses
 * @returns {string[]}
 */
export function incompleteDetails(responses) {
  const details = [];
  for (const res of responses || []) {
    if (!res || !res.incomplete) continue;
    const note = (res.note || '').trim();
    if (note && !details.includes(note)) details.push(note);
  }
  return details;
}

/**
 * 要望の欄に「まだ投稿はありません」を出してよいか。取得に失敗した時・途中までしか読めていない時は出さない。
 * @param {{ count: number, incomplete?: boolean, error?: string | null }} state
 * @returns {boolean}
 */
export function showWishesEmptyMessage({ count, incomplete, error }) {
  return !error && !incomplete && count === 0;
}
