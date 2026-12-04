/**
 * 画面が見つからない時（404）と、画面の表示中に想定外の失敗が起きた時（Next.js のエラーの境界）に出す文。
 *
 * どちらも Next.js の既定のままだと英語（`404 | This page could not be found.`・
 * `Application error: a client-side exception has occurred …`）が出て、戻り先も無い。
 */

export const NOT_FOUND_TITLE = 'ページが見つかりません';

export const NOT_FOUND_MESSAGE =
  '開こうとしたページは見つかりませんでした。URL が正しいかを確かめるか、ホームから開き直してください。';

export const UNEXPECTED_ERROR_TITLE = '画面を表示できませんでした';

export const UNEXPECTED_ERROR_MESSAGE =
  '画面の表示中に問題が起きました。「再読み込み」を押してください。続く場合は、ホームから開き直してください。';
