/**
 * 回答を待つ間、時間がかかっているときだけ添える案内。
 *
 * 共有のナレッジベース（NextGen）は、10 分使われないと検索の準備が止まり、次の最初の検索に
 * 十数秒〜20 秒ほどかかる（docs/decisions-2026-11-19-kb-nextgen-switch.md §4。
 * 2026-12-03 の dev 集計では、遅い回の検索だけで 11.7〜20.6 秒、速い回は最大 4.0 秒）。
 *
 * 出す条件（#285 の itai 提案・2026-12-04、共有 dev の 69 件で 52% に出て、遅い 31 件のうち 30 件を拾う）:
 * - 法令モードでは出さない（法令の KB は Managed で、止まった後の待ちが無い。決定記録 §5）
 * - この画面で、前に資料を検索した回答が返ってから 10 分以上あいている（開いて最初の質問を含む）
 * - 送信から 6 秒を超えても回答が返らない
 */

/** 案内を出し始めるまでの待ち時間（ミリ秒）。速い回の検索（最大 4 秒）より長くする。 */
export const SEARCH_WAIT_NOTICE_AFTER_MS = 6000;

/** KB が使われずに止まるまでの時間（ミリ秒）。これ以上あいた後の質問だけ案内の対象にする。 */
export const SEARCH_IDLE_THRESHOLD_MS = 10 * 60 * 1000;

/** 案内の文言。6 秒の時点では回答を作っている最中のこともあるので、検索中と言い切らない。 */
export const SEARCH_WAIT_NOTICE_TEXT =
  '回答を準備しています。しばらく使われていなかったときは、最初の資料の検索に 20 秒ほどかかることがあります';

/**
 * この質問が案内の対象か（遅い最初の検索になりそうか）を返す。
 * @param {{ isLawMode: boolean, lastSearchedAnswerAt: number | null, sentAt: number }} input
 *   lastSearchedAnswerAt: この画面で、前に資料を検索した回答が返った時刻（ミリ秒）。無ければ null
 * @returns {boolean}
 */
export function isSearchWaitNoticeTarget({ isLawMode, lastSearchedAnswerAt, sentAt }) {
  if (isLawMode) return false;
  if (lastSearchedAnswerAt === null || !Number.isFinite(lastSearchedAnswerAt)) return true;
  return sentAt - lastSearchedAnswerAt >= SEARCH_IDLE_THRESHOLD_MS;
}

/**
 * 回答の種類が、KB を検索したものか（聞き返しは検索しないので数えない）。
 * @param {string | undefined} responseType
 * @returns {boolean}
 */
export function isSearchedResponse(responseType) {
  return responseType !== 'clarify';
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
