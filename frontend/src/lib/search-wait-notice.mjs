/**
 * 回答を待つ間、時間がかかっているときだけ添える案内。
 *
 * 共有のナレッジベースは、しばらく使われないと検索の準備が止まり、次の最初の検索に
 * 十数秒〜20 秒ほどかかる（docs/decisions-2026-11-19-kb-nextgen-switch.md §4。
 * 2026-12-03 の dev 集計では、遅い回の検索だけで 13.9〜20.6 秒）。
 *
 * 画面が数えられるのは「送信から回答が返るまで」で、検索だけの時間ではない。回答を作る時間も
 * 入るので、6 秒は検索が速い回でもほとんど超える（2026-11-19〜12-04 の dev の通常モード 69 件で、
 * 6 秒超は 66 件。検索が遅かったのは 31 件）。そこで、検索が止まっていそうな時（この画面で、
 * 資料を検索した回答が前に返ってから 10 分以上あいている。開いて最初の質問を含む）だけ出す。
 * 同じ 69 件では、検索が遅い 31 件のうち 30 件、速い 38 件のうち 6 件に出る。
 */

/** 案内を出し始めるまでの待ち時間（ミリ秒）。速い回の検索（0.5〜4 秒）より長くする。 */
export const SEARCH_WAIT_NOTICE_AFTER_MS = 6000;

/**
 * 「しばらく使われていなかった」とみなす間（ミリ秒）。
 * 共有のナレッジベースが使われずに止まるまでの時間（決定記録 §4 の 10 分）に合わせる。
 */
export const SEARCH_IDLE_BEFORE_NOTICE_MS = 10 * 60 * 1000;

/** 案内の文言。6 秒の時点では、速い回はもう回答を作っているので「検索中」と言い切らない。 */
export const SEARCH_WAIT_NOTICE_TEXT =
  '回答を準備しています。しばらく使われていなかったときは、最初の資料の検索に 20 秒ほどかかることがあります';

/**
 * 返ってきた回答が、共有のナレッジベースを検索した回答かどうか。
 * 法令モードは別のナレッジベース（止まった後の待ちが無い）を使う。聞き返しは検索の前に返る。
 * @param {{ isLawMode: boolean, responseType?: string | null }} answer
 * @returns {boolean}
 */
export function isSharedKbSearchAnswer({ isLawMode, responseType }) {
  return !isLawMode && responseType !== 'clarify';
}

/**
 * この送信の待ちで、案内を出してよいかを送信の時点で決める。
 * 起点は「回答が画面に返った時刻」。検索が終わった時刻との差（回答を作る十数秒）は 10 分に対して
 * 小さいので、近似として使う。端末の時計で数えるのは、端末のスリープ中の時間も間に入れるため。
 * @param {object} input
 * @param {boolean} input.isLawMode 法令モードか（出さない）
 * @param {boolean} input.isResearch じっくり調査の受付か（出さない。進み具合は別に表示する）
 * @param {number | null} input.lastSearchAnswerAt この画面で、検索した回答が最後に返った時刻（ミリ秒。まだ無ければ null）
 * @param {number} input.now 送信の時刻（ミリ秒）
 * @returns {boolean}
 */
export function shouldOfferSearchWaitNotice({ isLawMode, isResearch, lastSearchAnswerAt, now }) {
  if (isLawMode || isResearch) return false;
  if (!Number.isFinite(lastSearchAnswerAt)) return true;
  if (!Number.isFinite(now)) return true;
  // 端末の時計が戻された時は間が分からないので、出す側に倒す
  if (now < lastSearchAnswerAt) return true;
  return now - lastSearchAnswerAt >= SEARCH_IDLE_BEFORE_NOTICE_MS;
}

/**
 * 待ち始めてからの経過時間に応じて、添える案内を返す（出さないときは空文字）。
 * @param {number} elapsedMs 待ち始めてからの経過時間（ミリ秒）
 * @returns {string}
 */
export function searchWaitNotice(elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < SEARCH_WAIT_NOTICE_AFTER_MS) return '';
  return SEARCH_WAIT_NOTICE_TEXT;
}
