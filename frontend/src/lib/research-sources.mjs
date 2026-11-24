// じっくり調べるの検索対象（技術資料・法令・ノウハウ）を選ぶ（純粋関数）。
// 段階 2'-c（docs/api/rag-research.md C1・E6）: 使える対象は quota 応答の sources.available。
// 前の回の資料（round: 'previous'）は本文の資料名から開けるが、参考資料の一覧には出さない（D13）。

export const RESEARCH_SOURCE_LABELS = {
  document: '技術資料',
  law: '法令',
  knowhow: 'ノウハウ',
};

const ORDER = ['document', 'law', 'knowhow'];

/** quota 応答から、この利用者が選べる検索対象。応答が古い・不正なら技術資料だけ。 */
export function availableResearchSources(quota) {
  const available = quota && quota.sources && Array.isArray(quota.sources.available)
    ? quota.sources.available
    : [];
  const result = ORDER.filter((source) => available.includes(source));
  return result.length ? result : ['document'];
}

/** 選択を、選べる対象の中に収める。空になったら技術資料。 */
export function normalizeResearchSources(selected, available) {
  const result = ORDER.filter((source) => available.includes(source) && (selected || []).includes(source));
  return result.length ? result : [available.includes('document') ? 'document' : available[0]];
}

/** 1 つを切り替える。最後の 1 つは外せない。 */
export function toggleResearchSource(selected, source, available) {
  if (!available.includes(source)) return normalizeResearchSources(selected, available);
  const next = selected.includes(source) ? selected.filter((item) => item !== source) : [...selected, source];
  return next.length ? normalizeResearchSources(next, available) : selected;
}

/** 参考資料の一覧に出す資料（前の回の資料を除く）。 */
export function listedSourceDocuments(documents) {
  return (documents || []).filter((document) => document && document.round !== 'previous');
}

/** 画面の設定値（NEXT_PUBLIC_RESEARCH_MODE）を off / beta / on にそろえる。知らない値は off。 */
export function researchModeSetting(value) {
  return value === 'beta' || value === 'on' ? value : 'off';
}

/** この利用者の画面に「じっくり調べる」を出すか。管理者と分かるまで（isAdmin が true になるまで）は出さない。 */
export function canUseResearch(setting, isAdmin) {
  return setting !== 'off' && isAdmin === true;
}
