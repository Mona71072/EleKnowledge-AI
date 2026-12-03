/**
 * 回答を待つ間、時間がかかっているときだけ添える案内。
 *
 * 共有のナレッジベースは、しばらく使われないと検索の準備が止まり、次の最初の検索に
 * 十数秒〜20 秒ほどかかる（docs/decisions-2026-11-19-kb-nextgen-switch.md §4。
 * 2026-12-03 の dev 集計では、遅い回の検索だけで 13.9〜20.6 秒）。
 * 速い回（数秒）では出さないように、待ち始めてから一定の時間がたってから出す。
 */

/** 案内を出し始めるまでの待ち時間（ミリ秒）。速い回の検索（0.5〜4 秒）より長くする。 */
export const SEARCH_WAIT_NOTICE_AFTER_MS = 6000;

/** 案内の文言。 */
export const SEARCH_WAIT_NOTICE_TEXT =
  '資料を探しています。しばらく使われていなかったときは、最初の検索に 20 秒ほどかかることがあります';

/**
 * 待ち始めてからの経過時間に応じて、添える案内を返す（出さないときは空文字）。
 * @param {number} elapsedMs 待ち始めてからの経過時間（ミリ秒）
 * @returns {string}
 */
export function searchWaitNotice(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < SEARCH_WAIT_NOTICE_AFTER_MS) return '';
  return SEARCH_WAIT_NOTICE_TEXT;
}
