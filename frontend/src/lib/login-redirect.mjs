/**
 * ログイン画面へ移る時の URL を 1 か所で組み立てる。
 *
 * 認証切れで移る時だけ `reason=expired` を付け、ログイン画面はそれを見て
 * 「有効期限が切れた」案内を出す。理由の値は決めた 1 つだけを受け付け、
 * それ以外（未知の値・空・複数指定の別の値）は無いものとして扱う。
 * URL の文字列そのものは画面に出さない（案内の文面は固定）。
 */
import { safeNextPath } from './safe-next-path.mjs';

/** 認証切れ（API の 401・トークンが取れない）でログイン画面へ移ったことを表す値 */
export const LOGIN_REASON_EXPIRED = 'expired';

/** 認証切れで移った時にログイン画面へ出す案内の文面 */
export const LOGIN_EXPIRED_NOTICE = 'ログインの有効期限が切れました。再度ログインしてください。';

const ALLOWED_REASONS = new Set([LOGIN_REASON_EXPIRED]);

/**
 * クエリの値から、受け付ける理由だけを返す。それ以外は null。
 * 配列（`searchParams.getAll('reason')`）を渡した時は、値がちょうど 1 つの時だけ判定する。
 * 同じ名前を 2 つ以上並べた URL は、並び順で結果が変わらないよう、無いものとして扱う。
 * @param {string | readonly string[] | null | undefined} raw
 * @returns {'expired' | null}
 */
export function parseLoginReason(raw) {
  const value = Array.isArray(raw) ? (raw.length === 1 ? raw[0] : null) : raw;
  if (typeof value !== 'string') return null;
  return ALLOWED_REASONS.has(value) ? value : null;
}

/**
 * ログイン画面への URL を組み立てる。
 * `next` は safeNextPath で検証し、外へ飛ぶ値やホーム（`/`）なら付けない。
 * `reason` は受け付ける値の時だけ付ける。
 * @param {string | null | undefined} next ログイン後に戻る画面のパス
 * @param {string | null | undefined} [reason] ログイン画面へ移る理由
 * @returns {string}
 */
export function buildLoginPath(next, reason) {
  const params = [];
  const safeNext = safeNextPath(next);
  if (safeNext !== '/') params.push(`next=${encodeURIComponent(safeNext)}`);
  const safeReason = parseLoginReason(reason);
  if (safeReason) params.push(`reason=${safeReason}`);
  return params.length ? `/login?${params.join('&')}` : '/login';
}
