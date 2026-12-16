/**
 * チャットの送信（POST /rag/query・じっくり調べるの受付）が失敗した時に、
 * 利用者へ出す文を決める。
 *
 * API Gateway の既定の本文（`Endpoint request timed out`・`Too Many Requests`・
 * `Forbidden`・`Internal server error`）、axios の `Network Error`、rag の英語の
 * 検証文（`Query must be at most 2000 characters` など）を画面にそのまま出さないため、
 * 状態コードとサーバーの `error` の名前から日本語の固定の文に切り替える。
 *
 * サーバーが利用者向けに日本語で書いた文は、決めた `error` の名前の時だけそのまま出す。
 * 名前だけで通すと、同じ名前で英語や内部の文を返す API（chat-management の 500 など）が
 * 混ざるため、本文に日本語が含まれ、URL を含まないことも確かめる。
 */

/** rag の質問の上限（lambda/rag/rag-function/app.py の RAG_QUERY_MAX_LENGTH）。Python の len と同じく文字（コードポイント）で数える */
export const CHAT_QUERY_MAX_LENGTH = 2000;

/**
 * サーバーが利用者向けの日本語の文を返す `error` の名前。
 * - InternalServerError: rag の 500（telemetry.GENERIC_500_MESSAGE）
 * - TooManyRequests: WAF の利用者ごとの 429（security-waf-template.yaml の独自の本文）
 * - FeatureUnavailable: 先輩チャット・法令モードが使えない時の 403
 * - SessionModeMismatch・SenpaiConversationMismatch: 会話の種類が合わない時の 409
 * - KnowledgeUnavailable: ノウハウ検索の準備ができていない時の 503
 * - GenerationTimeout: 回答の作成の時間切れの 503（やり直さない直しで追加される予定）
 */
export const SERVER_MESSAGE_ERROR_NAMES = Object.freeze([
  'InternalServerError',
  'TooManyRequests',
  'FeatureUnavailable',
  'SessionModeMismatch',
  'SenpaiConversationMismatch',
  'KnowledgeUnavailable',
  'GenerationTimeout',
]);

/** 利用者に出す固定の文。何が起きたかと、次に何をすればよいかを 1 つの帯で読めるようにする */
export const CHAT_SEND_ERROR_MESSAGES = Object.freeze({
  // 許可された回線の外では、事前の確認の通信（CORS の preflight）が拒まれて状態コードが画面に届かず、通信の失敗に見える。
  // そのため、通信の失敗の文にも社内のネットワークの確認を入れる
  network: '通信できなかったため、質問を送れませんでした。ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、もう一度送ってください。',
  tooLong: `質問が長すぎるため、送れませんでした。質問は ${CHAT_QUERY_MAX_LENGTH.toLocaleString('en-US')} 文字以内に短くして、もう一度送ってください。`,
  emptyQuery: '質問が入力されていないため、送れませんでした。質問を入力してから送ってください。',
  badRequest: '質問を受け付けられませんでした。ページを再読み込みしてから、もう一度送ってください。',
  forbidden: 'アクセスが許可されなかったため、質問を送れませんでした。社内のネットワークから接続しているかを確かめてください。続く場合は管理者にお問い合わせください。',
  sessionNotFound: 'この会話が見つからないため、続けて質問できませんでした。「新規チャット」から質問してください。',
  rateLimited: '利用が集中しているため、受け付けられませんでした。1 分ほど待ってから、もう一度送ってください。',
  serverError: 'サーバーで問題が起きたため、回答を作れませんでした。少し待ってから、もう一度送ってください。',
  unavailable: 'サービスが一時的に使えない状態です。少し待ってから、もう一度送ってください。',
  // 新しい会話の 1 問目では、画面がまだ会話を一覧に持っていない。「この会話を開き直す」とは書かず、再読み込みを案内する
  timeout: '回答の作成に時間がかかり、画面で受け取れませんでした。少し待ってからページを再読み込みすると、会話の一覧から回答を確認できる場合があります。見つからなければ、もう一度送ってください。',
  unknown: '質問を送れませんでした。少し待ってから、もう一度送ってください。続く場合は、ページを再読み込みしてください。',
});

/** じっくり調べるの受付が、決めた理由で断られた時の文（サーバーの `error` の名前で分ける） */
export const RESEARCH_SEND_ERROR_MESSAGES = Object.freeze({
  DailyLimitExceeded: 'じっくり調査は、本日の回数の上限に達しました。「通常」に切り替えて質問してください。',
  ResearchAlreadyRunning: 'このアカウントでは、別のじっくり調査が実行中です。終わってから、もう一度送ってください。',
  ResearchUnavailable: 'じっくり調査の受付に失敗しました。少し待ってから、同じ質問をもう一度送ってください。',
});

/**
 * 送る前に、質問が字数の上限を超えているか（rag と同じく、空白も含めて文字（コードポイント）で数える）。
 * 超えていれば送らずに案内し、打った質問は入力欄に残す。
 * @param {string | null | undefined} query
 */
export function isChatQueryTooLong(query) {
  return typeof query === 'string' && [...query].length > CHAT_QUERY_MAX_LENGTH;
}

const SERVER_MESSAGE_NAMES = new Set(SERVER_MESSAGE_ERROR_NAMES);
const JAPANESE_TEXT = /[぀-ヿ㐀-鿿]/u;
const URL_LIKE = /(?:https?|s3):\/\/|www\./iu;
const SERVER_MESSAGE_MAX_LENGTH = 200;
// rag の検証の文（lambda/rag/rag-function/app.py の validation_error）。見分けるためだけに使い、画面には出さない
const QUERY_TOO_LONG = /^Query must be at most \d+ characters$/u;
const QUERY_REQUIRED = /^Query is required$/u;
const SESSION_NOT_FOUND = /^Session not found$/u;

/**
 * 決めた名前で、日本語の、URL を含まない短い文の時だけ返す。それ以外は null。
 * @param {unknown} data
 * @returns {string | null}
 */
function trustedServerMessage(data) {
  if (!data || typeof data !== 'object') return null;
  const { error, message } = /** @type {{ error?: unknown, message?: unknown }} */ (data);
  if (typeof error !== 'string' || !SERVER_MESSAGE_NAMES.has(error)) return null;
  if (typeof message !== 'string') return null;
  const text = message.trim();
  if (!text || text.length > SERVER_MESSAGE_MAX_LENGTH) return null;
  if (!JAPANESE_TEXT.test(text) || URL_LIKE.test(text)) return null;
  return text;
}

/**
 * 応答が届かなかった（通信の失敗）か。
 * axios は応答が無い失敗に `request` を付け、`code` に ERR_NETWORK などを入れる。
 * Amplify の通信の失敗は名前が NetworkError になる。
 * @param {any} err
 */
function isNetworkFailure(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'NetworkError') return true;
  if (err.isAxiosError !== true || err.response) return false;
  return true;
}

/**
 * 送信の失敗から、利用者に出す文を返す。
 * @param {unknown} err axios の失敗、または送信の途中で投げられた値
 * @param {{ query?: string | null }} [options] 送った質問（字数の上限を超えたかの判定だけに使う）
 * @returns {string}
 */
export function chatSendErrorMessage(err, options = {}) {
  const e = /** @type {any} */ (err);
  const status = e && typeof e === 'object' ? e.response?.status : undefined;
  if (typeof status !== 'number') {
    return isNetworkFailure(e) ? CHAT_SEND_ERROR_MESSAGES.network : CHAT_SEND_ERROR_MESSAGES.unknown;
  }

  const serverMessage = trustedServerMessage(e.response?.data);
  if (serverMessage) return serverMessage;

  const data = e.response?.data;
  const serverError = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
  const serverText = data && typeof data === 'object' && typeof data.message === 'string' ? data.message : '';

  if (status === 400) {
    // 理由はサーバーの検証の文で見分ける（画面には出さない）。文が無い時だけ、送った質問の字数で判定する
    if (QUERY_TOO_LONG.test(serverText)) return CHAT_SEND_ERROR_MESSAGES.tooLong;
    if (QUERY_REQUIRED.test(serverText)) return CHAT_SEND_ERROR_MESSAGES.emptyQuery;
    const query = typeof options.query === 'string' ? options.query : '';
    return !serverText && [...query].length > CHAT_QUERY_MAX_LENGTH
      ? CHAT_SEND_ERROR_MESSAGES.tooLong
      : CHAT_SEND_ERROR_MESSAGES.badRequest;
  }
  if (status === 403) return CHAT_SEND_ERROR_MESSAGES.forbidden;
  // 会話が無い時の 404 は rag が error: NotFound・message: Session not found で返す。経路が無い時や、
  // 機能が無効な時の 404（同じ NotFound の名前を使う API がある）は会話の案内にしない
  if (status === 404) {
    if (serverError === 'NotFound' && data?.reason === 'ResearchSessionUnavailable') {
      return CHAT_SEND_ERROR_MESSAGES.sessionNotFound;
    }
    return serverError === 'NotFound' && SESSION_NOT_FOUND.test(serverText)
      ? CHAT_SEND_ERROR_MESSAGES.sessionNotFound
      : CHAT_SEND_ERROR_MESSAGES.unknown;
  }
  if (status === 429) return CHAT_SEND_ERROR_MESSAGES.rateLimited;
  if (status === 503) return CHAT_SEND_ERROR_MESSAGES.unavailable;
  if (status === 504) return CHAT_SEND_ERROR_MESSAGES.timeout;
  if (status >= 500) return CHAT_SEND_ERROR_MESSAGES.serverError;
  if (status >= 400) return CHAT_SEND_ERROR_MESSAGES.badRequest;
  return CHAT_SEND_ERROR_MESSAGES.unknown;
}

/**
 * ストリーミングの送信が 200 以外で返った時の文。同期の送信と同じ文にする（本文の英語は出さない）。
 * @param {number} status
 * @param {unknown} body 応答の本文（JSON を読めた時）
 * @param {string | null} [query] 送った質問（400 の理由を字数で見分ける時に使う）
 * @returns {string}
 */
export function chatStreamHttpErrorMessage(status, body, query) {
  return chatSendErrorMessage({ response: { status, data: body } }, { query });
}

/**
 * ストリーミングの途中で error のイベントが届いた時の文。サーバーが用意した日本語の文だけを通し、
 * それ以外（英語の文・内部の文）は固定の文にする。
 * @param {unknown} error error のイベントの中身
 * @returns {string}
 */
export function chatStreamErrorEventMessage(error) {
  return chatSendErrorMessage({ response: { status: 500, data: error } });
}
