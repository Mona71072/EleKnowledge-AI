/**
 * 画面を開いた時の確認（Amplify の getCurrentUser・fetchUserAttributes）が失敗した時に、
 * 「ログインしていない・ログインが切れた」のか、それ以外（通信の失敗など）なのかを分ける。
 *
 * ログイン画面は開くとサインアウトするため、通信の失敗でログイン画面へ送ると、
 * 一時的な失敗でもログインをやり直させてしまう。ログイン画面へ送るのは、下の名前の
 * 失敗だけにする。名前が分からない失敗は、サインアウトさせない側（その場で案内を出す）に倒す。
 *
 * 名前の根拠（aws-amplify v6 の @aws-amplify/auth）:
 * - getCurrentUser は、トークンが無い・更新できずに消えた時に UserUnAuthenticatedException を投げる
 *   （utils/types.ts の assertAuthTokens）
 * - トークンの更新が NotAuthorizedException なら、トークンを消して「無し」として扱う。
 *   TokenRevokedException などは、トークンを消してその名前のまま投げる
 *   （tokenProvider/TokenOrchestrator.ts の handleErrors・isAuthenticationError）
 * - 通信の失敗は NetworkError などの別の名前で投げ、トークンは消さない
 */

/** ログインをやり直すしかない失敗の名前 */
export const SIGNED_OUT_ERROR_NAMES = Object.freeze([
  'UserUnAuthenticatedException',
  'NotAuthorizedException',
  'TokenRevokedException',
  'UserNotFoundException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
  'RefreshTokenReuseException',
]);

const NAMES = new Set(SIGNED_OUT_ERROR_NAMES);

/** 開いた時の確認が、ログインの問題以外で失敗した時に出す文 */
export const PAGE_LOAD_FAILED_MESSAGE =
  '画面を読み込めませんでした。ネットワークの接続を確かめてから、ページを再読み込みしてください。';

/**
 * ログインしていない・ログインが切れたことを表す失敗か。
 * @param {unknown} err
 * @returns {boolean}
 */
export function isSignedOutError(err) {
  const name = err && typeof err === 'object' ? /** @type {{ name?: unknown }} */ (err).name : undefined;
  return typeof name === 'string' && NAMES.has(name);
}

/**
 * Amplify の fetchAuthSession を呼び、結果を 3 つに分ける。
 * - ok: 呼べた（トークンが無いかどうかは呼ぶ側が見る）
 * - signedOut: ログインが無い・切れた（ログイン画面へ送ってよい）
 * - failed: それ以外（通信の失敗など）。ログイン画面へは送らず、その場で案内する
 *
 * 以前の getIdToken・getUserInfo は、通信の失敗でも null を返していたため、資料を開く画面や
 * 管理画面のガードが「ログインしていない」と見なしてログイン画面へ送り、サインアウトさせていた。
 * @template T
 * @param {() => Promise<T>} fetchSession
 * @returns {Promise<{ status: 'ok', session: T } | { status: 'signedOut' } | { status: 'failed' }>}
 */
export async function readAuthSession(fetchSession) {
  try {
    return { status: 'ok', session: await fetchSession() };
  } catch (err) {
    return isSignedOutError(err) ? { status: 'signedOut' } : { status: 'failed' };
  }
}
