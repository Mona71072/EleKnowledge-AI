/**
 * お知らせの管理画面で、保存（作成・更新）が入力の誤りで断られた時に出す文。
 *
 * お知らせの write API（lambda/announcements/write/app.py）は、入力の検証の結果を英語の文
 * （`title is required`・`invalid timestamp: '…'` など）で返す。入力値をそのまま含む文もあるため、
 * 画面には出さず、文の形で見分けて日本語の固定の文に切り替える。
 */

const SAVE_FAILED = '保存できませんでした';

/** @type {ReadonlyArray<readonly [RegExp, (match: RegExpMatchArray) => string]>} */
const VALIDATION_MESSAGES = Object.freeze([
  [/^title is required$/u, () => 'タイトルを入力してから、もう一度保存してください。'],
  [/^title must be <= (\d+) chars$/u, (m) => `タイトルが長すぎます。${Number(m[1]).toLocaleString('en-US')} 文字以内に短くしてから、もう一度保存してください。`],
  [/^body must be <= (\d+) chars$/u, (m) => `本文が長すぎます。${Number(m[1]).toLocaleString('en-US')} 文字以内に短くしてから、もう一度保存してください。`],
  [/^scheduled status requires publishAt$/u, () => '予約公開には、公開する日時が必要です。日時を指定してから、もう一度保存してください。'],
  [/^scheduled publishAt must be in the future$/u, () => '予約公開の日時が過ぎています。これから先の日時を指定してから、もう一度保存してください。'],
  [/^maintenance requires startAt and endAt$/u, () => 'メンテナンスには、開始と終了の日時が必要です。両方を入力してから、もう一度保存してください。'],
  [/^startAt must be before endAt$/u, () => 'メンテナンスの開始の日時が、終了の日時より後になっています。開始を終了より前にしてから、もう一度保存してください。'],
  [/^日時の形式が正しくありません。公開・開始・終了日時を確認してください。$/u,
    () => '日時の形式が正しくありません。日時を選び直してから、もう一度保存してください。'],
  [/^(?:invalid timestamp: .*|publishAt must be a valid ISO-8601 timestamp|startAt\/endAt must be valid ISO-8601 timestamps)$/su,
    () => '日時の形式が正しくありません。日時を選び直してから、もう一度保存してください。'],
  [/^(?:type|severity|status) must be one of .*$/su, () => '種別・重要度・状態のどれかの値が正しくありません。ページを再読み込みしてから、もう一度保存してください。'],
]);

/**
 * 保存の 400 の文を返す。見分けられない時は null（呼ぶ側で既定の文にする）。
 * @param {{ status?: number | null, data?: unknown }} failure
 * @returns {string | null}
 */
export function describeAnnouncementSaveFailure(failure) {
  if (!failure || failure.status !== 400) return null;
  const data = failure.data && typeof failure.data === 'object' ? /** @type {Record<string, unknown>} */ (failure.data) : {};
  const message = typeof data.message === 'string' ? data.message.trim() : '';
  for (const [pattern, toText] of VALIDATION_MESSAGES) {
    const match = message.match(pattern);
    if (match) return `${SAVE_FAILED}。${toText(match)}`;
  }
  return null;
}

/** 画面の中で日時を読めなかった時（resolveAnnouncementPublishFields の `Invalid scheduleAt`）の文 */
export const ANNOUNCEMENT_SCHEDULE_INVALID_MESSAGE =
  `${SAVE_FAILED}。予約公開の日時を読み取れませんでした。日時を選び直してから、もう一度保存してください。`;

/**
 * 保存・表示終了・削除の失敗から、画面に出す文を返す。
 * API の失敗（ApiRequestError）は、その文（利用者に出してよい日本語）をそのまま使う。
 * それ以外（画面の中の例外）は、内部の英語を出さずに固定の文にする。
 * @param {unknown} err
 * @param {string} fallback
 * @returns {string}
 */
export function announcementActionErrorMessage(err, fallback) {
  if (err && typeof err === 'object' && /** @type {{ name?: unknown }} */ (err).name === 'ApiRequestError') {
    const message = /** @type {{ message?: unknown }} */ (err).message;
    if (typeof message === 'string' && message) return message;
  }
  if (err instanceof Error && err.message === 'Invalid scheduleAt') return ANNOUNCEMENT_SCHEDULE_INVALID_MESSAGE;
  return fallback;
}
