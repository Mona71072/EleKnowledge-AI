/**
 * お知らせ・管理画面（ダッシュボード・費用・失敗一覧）・トラブルシュートの API が失敗した時に、
 * 利用者へ出す文を決める。
 *
 * サーバーや API Gateway が返す英語（`Failed to load announcements`・`Admin privilege required`・
 * `invalid timestamp: …`・`Forbidden` など）、`Request failed (NNN)`、ブラウザーの `Failed to fetch` を
 * 画面にそのまま出さないため、状態コードと `error` の名前から日本語の固定の文に切り替える。
 *
 * 文は「（原因）ため、（何ができなかったか）。（次に何をすればよいか）」の形にそろえる。
 * 「何ができなかったか」は呼ぶ側が渡す（例: 「お知らせを読み込めませんでした」）。
 */

/** 原因ごとの「〜ため」と「次に何をすればよいか」 */
export const API_ERROR_REASONS = Object.freeze({
  // 許可された回線の外では、事前の確認の通信（CORS の preflight）が拒まれて状態コードが届かず、通信の失敗に見える。
  // ログインが切れた時に CORS の見出しの無い 401 が返る API（トラブルシュート）も同じ見え方になるため、再読み込みを案内する
  network: Object.freeze({
    cause: '通信できなかったため',
    next: 'ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、ページを再読み込みしてください。',
  }),
  unauthorized: Object.freeze({
    cause: 'ログインの状態を確かめられなかったため',
    next: 'ページを再読み込みしてください。ログイン画面が出たら、ログインし直してください。',
  }),
  adminRequired: Object.freeze({
    cause: '管理者の権限を確かめられなかったため',
    next: '管理者のアカウントでログインし直してください。',
  }),
  forbidden: Object.freeze({
    cause: 'アクセスが許可されなかったため',
    next: '社内のネットワークから接続しているかを確かめてください。続く場合は管理者にお問い合わせください。',
  }),
  notFound: Object.freeze({
    cause: '対象が見つからなかったため',
    next: 'ページを再読み込みして、最新の一覧から選び直してください。',
  }),
  badRequest: Object.freeze({
    cause: '内容を受け付けられなかったため',
    next: '入力した内容を確かめてから、もう一度お試しください。',
  }),
  conflict: Object.freeze({
    cause: 'ほかの操作と重なったため',
    next: 'ページを再読み込みしてから、もう一度お試しください。',
  }),
  rateLimited: Object.freeze({
    cause: '利用が集中しているため',
    next: '1 分ほど待ってから、もう一度お試しください。',
  }),
  timeout: Object.freeze({
    cause: '処理に時間がかかりすぎたため',
    next: '少し待ってから、もう一度お試しください。',
  }),
  unavailable: Object.freeze({
    cause: 'サービスが一時的に使えないため',
    next: '少し待ってから、もう一度お試しください。',
  }),
  serverError: Object.freeze({
    cause: 'サーバーで問題が起きたため',
    next: '少し待ってから、もう一度お試しください。続く場合は管理者にお問い合わせください。',
  }),
  unknown: Object.freeze({
    cause: '',
    next: '少し待ってから、もう一度お試しください。続く場合は、ページを再読み込みしてください。',
  }),
});

// 管理 API の 403（metrics・お知らせの write は `Admin privilege required`、chat-management は `Admin privileges required`）
const ADMIN_REQUIRED = /^Admin privileges? required$/u;
const JAPANESE_TEXT = /[぀-ヿ㐀-鿿]/u;
const URL_LIKE = /(?:https?|s3):\/\/|www\./iu;
const SERVER_TEXT_MAX_LENGTH = 200;

/**
 * 失敗の原因を決める。
 * @param {{ status?: number | null, data?: unknown, network?: boolean }} failure
 * @returns {keyof typeof API_ERROR_REASONS}
 */
export function apiErrorKind(failure) {
  if (!failure || failure.network) return 'network';
  const status = failure.status;
  if (typeof status !== 'number') return 'unknown';
  const data = failure.data && typeof failure.data === 'object' ? /** @type {Record<string, unknown>} */ (failure.data) : {};
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  if (status === 400 || status === 422) return 'badRequest';
  if (status === 401) return 'unauthorized';
  if (status === 403) return ADMIN_REQUIRED.test(message) ? 'adminRequired' : 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rateLimited';
  if (status === 503) return 'unavailable';
  if (status === 504) return 'timeout';
  if (status >= 500) return 'serverError';
  return 'unknown';
}

/**
 * サーバーが利用者向けに日本語で書いた短い文（URL を含まない）を返す。それ以外は空。
 * トラブルシュートの API は `{error: "<日本語の文>"}`、ほかは `{message: "<日本語の文>"}` で返す。
 * @param {unknown} data
 * @returns {string}
 */
export function japaneseServerText(data) {
  if (!data || typeof data !== 'object') return '';
  const record = /** @type {Record<string, unknown>} */ (data);
  for (const value of [record.message, record.error]) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || text.length > SERVER_TEXT_MAX_LENGTH) continue;
    if (JAPANESE_TEXT.test(text) && !URL_LIKE.test(text)) return text;
  }
  return '';
}

/**
 * 利用者に出す文を返す。
 * @param {string} what 何ができなかったか（例: 「お知らせを読み込めませんでした」）。句点は付けない
 * @param {{ status?: number | null, data?: unknown, network?: boolean }} failure
 * @param {{ serverText?: boolean }} [options] serverText: サーバーの日本語の文を「何ができなかったか」の後に添える（4xx だけ）
 * @returns {string}
 */
export function apiErrorMessage(what, failure, options = {}) {
  const kind = apiErrorKind(failure);
  const reason = API_ERROR_REASONS[kind];
  const head = reason.cause ? `${reason.cause}、${what}。` : `${what}。`;
  const status = failure?.status;
  if (options.serverText && typeof status === 'number' && status >= 400 && status < 500 && status !== 401) {
    const text = japaneseServerText(failure.data);
    if (text) return `${what}。${/[。．.!！?？]$/u.test(text) ? text : `${text}。`}`;
  }
  return `${head}${reason.next}`;
}

/**
 * axios の失敗を、apiErrorMessage に渡す形にする。応答が無ければ通信の失敗。
 * @param {unknown} err
 * @returns {{ status?: number, data?: unknown, network?: boolean }}
 */
export function axiosFailure(err) {
  const e = /** @type {any} */ (err);
  if (!e || typeof e !== 'object') return { status: undefined };
  const status = e.response?.status;
  if (typeof status === 'number') return { status, data: e.response.data };
  if (e.isAxiosError === true || e.name === 'NetworkError') return { network: true };
  return { status: undefined };
}

/** API の失敗。message は利用者に出してよい日本語の文 */
export class ApiRequestError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number | null, errorName?: string | null }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = typeof details.status === 'number' ? details.status : undefined;
    this.errorName = typeof details.errorName === 'string' ? details.errorName : undefined;
  }
}

/**
 * fetch で JSON を取る。失敗した時は、利用者に出せる文を持つ ApiRequestError を投げる。
 * ログインの状態を確かめる通信が失敗した時（readToken が failed）は、ログイン画面へは送らず通信の失敗として扱う。
 * @template T
 * @param {{
 *   url: string,
 *   init?: RequestInit,
 *   what: string,
 *   readToken: () => Promise<{ status: 'ok', token: string } | { status: 'signedOut' } | { status: 'failed' }>,
 *   fetchImpl?: typeof fetch,
 *   describe?: (failure: { status?: number, data?: unknown, network?: boolean }) => string | null | undefined,
 * }} options describe: 呼ぶ側が場面に合わせた文を返す時に使う（null なら既定の文）
 * @returns {Promise<T>}
 */
export async function requestApiJson({ url, init = {}, what, readToken, fetchImpl = fetch, describe }) {
  const fail = (failure) => {
    const text = (describe && describe(failure)) || apiErrorMessage(what, failure);
    const data = failure.data && typeof failure.data === 'object' ? /** @type {Record<string, unknown>} */ (failure.data) : {};
    throw new ApiRequestError(text, { status: failure.status, errorName: typeof data.error === 'string' ? data.error : null });
  };

  const tokenResult = await readToken();
  if (tokenResult.status === 'failed') fail({ network: true });
  const token = tokenResult.status === 'ok' ? tokenResult.token : null;

  /** @type {Response} */
  let res;
  try {
    res = await fetchImpl(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(/** @type {Record<string, string>} */ (init.headers) || {}),
      },
    });
  } catch {
    // ブラウザーの英語の文（Failed to fetch）は出さない
    return fail({ network: true });
  }
  if (!res.ok) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* 本文が JSON でない時（API Gateway の既定の応答など）は、状態コードだけで決める */
    }
    return fail({ status: res.status, data });
  }
  try {
    return /** @type {T} */ (await res.json());
  } catch {
    // 応答の形が壊れている（途中で切れた等）。英語の SyntaxError は出さない
    return fail({ status: 502 });
  }
}
