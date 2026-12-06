import { readIdToken, authHeaders } from './auth-helpers';
import { safeExternalHref } from './safe-external-href.mjs';

/**
 * どの回答の引用から文書を開いたか（到達ファネル「資料を開いた」の計測に使う）。
 * 中継ページ /doc → GET /rag/document に &s=&m= で渡り、rag Lambda が該当の assistant 行に
 * documentOpens を加算する。無くても文書は開ける。
 */
export interface DocumentOpenContext {
  sessionId?: string | null;
  messageId?: string | null;
}

function contextQuery(ctx?: DocumentOpenContext): string {
  if (!ctx?.sessionId || !ctx?.messageId) return '';
  return `&s=${encodeURIComponent(ctx.sessionId)}&m=${encodeURIComponent(ctx.messageId)}`;
}

/**
 * 過去データに保存されている S3 署名付き URL（または素の S3 HTTPS URL）を
 * `s3://bucket/key` URI に逆変換する。S3 の URL と判定できなければ null。
 *
 * 対応形式:
 * - virtual-hosted 形式: `https://<bucket>.s3.<region>.amazonaws.com/<key>?X-Amz-...`
 *   （リージョン省略の `https://<bucket>.s3.amazonaws.com/<key>` も含む）
 * - パス形式:            `https://s3.<region>.amazonaws.com/<bucket>/<key>?...`
 *
 * 署名クエリ（X-Amz-*）は捨てる。key は URL エンコードされている場合があるため
 * decodeURIComponent し、デコード済みの文字列で返す（/doc に渡すときに呼び出し側で
 * 一度だけ再エンコードする。二重エンコード禁止）。
 * パースに失敗した場合も throw せず null を返す（安全側に素通し）。
 */
function s3UriFromHttpsUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;

    let bucket: string;
    let rawKey: string;

    const virtualHosted = parsed.hostname.match(/^(.+)\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/);
    const pathStyle = parsed.hostname.match(/^s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/);

    if (virtualHosted) {
      bucket = virtualHosted[1];
      rawKey = parsed.pathname.replace(/^\//, '');
    } else if (pathStyle) {
      const [first, ...rest] = parsed.pathname.replace(/^\//, '').split('/');
      bucket = first;
      rawKey = rest.join('/');
    } else {
      return null;
    }

    if (!bucket || !rawKey) return null;
    return `s3://${bucket}/${decodeURIComponent(rawKey)}`;
  } catch {
    // URL・パーセントエンコードとして不正な場合。「S3 ではない」扱いにする。
    return null;
  }
}

/**
 * 引用文書へのリンク。
 *
 * バックエンドは署名付き URL ではなく `s3://` URI を返す。認証なしで開ける URL を
 * DynamoDB やチャット履歴に残さないためで、実 URL はユーザーが開く瞬間に
 * `GET /rag/document` から都度発行する。リンク先を中継ページ `/doc` にすることで、
 * URL をそのまま他人に共有しても相手はログインを求められる。
 *
 * 旧データ（#50 以前に発行済みの署名付き URL が保存されている履歴）も、S3 の URL と
 * 判定できれば bucket/key を `s3://` URI に逆変換して同じ中継ページに流す。
 * 保存済み URL は期限切れで AccessDenied になっていたが、都度発行に乗せ替えることで
 * 過去履歴の引用が復活し、DynamoDB に残る発行済み URL が流出しても意味を持たなくなる。
 * S3 と判定できない https の URL のみ従来どおりそのまま開かせる。それ以外（http: / javascript: など）はリンクにしない。
 */
export function documentHref(sourceUri: string | undefined | null, ctx?: DocumentOpenContext): string | undefined {
  if (!sourceUri) return undefined;
  if (sourceUri.startsWith('s3://')) {
    return `/doc?uri=${encodeURIComponent(sourceUri)}${contextQuery(ctx)}`;
  }
  const legacyS3Uri = s3UriFromHttpsUrl(sourceUri);
  if (legacyS3Uri) {
    return `/doc?uri=${encodeURIComponent(legacyS3Uri)}${contextQuery(ctx)}`;
  }
  return safeExternalHref(sourceUri);
}

/** PDF のページ指定はフラグメントで渡す（S3 の署名対象にはならない）。 */
export function documentHrefWithPage(
  sourceUri: string | undefined | null,
  pageNumber?: number,
  ctx?: DocumentOpenContext,
): string | undefined {
  const href = documentHref(sourceUri, ctx);
  if (!href || !pageNumber) return href;
  return `${href}#page=${pageNumber}`;
}

export class DocumentAuthRequiredError extends Error {
  constructor() {
    super('ログインが必要です');
    this.name = 'DocumentAuthRequiredError';
  }
}

/** 403 の時に出す文。原因（WAF の IP 制限・API の許可）は画面からは確実に分からないため決めつけない */
export const DOCUMENT_FORBIDDEN_MESSAGE =
  'この資料を開くことが許可されませんでした。社内のネットワークから接続しているかを確かめてください。続く場合は管理者にお問い合わせください。';

/** 応答が届かなかった時に出す文 */
export const DOCUMENT_NETWORK_MESSAGE =
  '通信できなかったため、資料を開けませんでした。ネットワークの接続と、社内のネットワークから接続しているかを確かめてから、もう一度開いてください。';

/**
 * 403・401 以外の失敗で出す文。サーバーの本文（`参照できない文書です`・`文書の取得に失敗しました`）や
 * API Gateway の英語（`Endpoint request timed out`・`Too Many Requests`）は出さず、状態コードと
 * `error` の名前で決める。どれも「何が起きたか」と「次に何をすればよいか」を 1 つの文で読めるようにする。
 */
export const DOCUMENT_ERROR_MESSAGES = Object.freeze({
  // GET /rag/document の 400（InvalidDocumentUri）。資料の場所が許可された範囲に無い・形が正しくない
  invalidUri: 'この資料の場所が正しくないため、開けませんでした。チャットに戻り、回答の中の資料のリンクからもう一度開いてください。',
  missingUri: 'どの資料を開くかが指定されていないため、開けませんでした。チャットに戻り、回答の中の資料のリンクから開いてください。',
  rateLimited: '利用が集中しているため、資料を開けませんでした。1 分ほど待ってから、もう一度開いてください。',
  timeout: '資料の準備に時間がかかりすぎたため、開けませんでした。少し待ってから、もう一度開いてください。',
  serverError: 'サーバーで問題が起きたため、資料を開けませんでした。少し待ってから、もう一度開いてください。',
  config: '資料を開くための設定が見つからないため、開けませんでした。管理者にお問い合わせください。',
  unknown: '資料を開けませんでした。少し待ってから、もう一度開いてください。続く場合は、チャットに戻って資料のリンクから開き直してください。',
});

/** 状態コードとサーバーの `error` の名前から、資料を開けなかった時の文を決める（401・403 は別の扱い） */
export function documentErrorMessage(status: number, errorName?: unknown): string {
  if (status === 400 && errorName === 'InvalidDocumentUri') return DOCUMENT_ERROR_MESSAGES.invalidUri;
  if (status === 429) return DOCUMENT_ERROR_MESSAGES.rateLimited;
  if (status === 504) return DOCUMENT_ERROR_MESSAGES.timeout;
  if (status >= 500) return DOCUMENT_ERROR_MESSAGES.serverError;
  return DOCUMENT_ERROR_MESSAGES.unknown;
}

/**
 * 403（アクセスが許可されない）。ログインし直しても直らないため、ログイン画面へは送らない。
 * GET /rag/document の Lambda は 403 を返さない（未ログインは 401）ので、403 は API Gateway の
 * 前段（WAF の IP 許可・リソースポリシーの IP 許可）から来る。
 */
export class DocumentForbiddenError extends Error {
  constructor() {
    super(DOCUMENT_FORBIDDEN_MESSAGE);
    this.name = 'DocumentForbiddenError';
  }
}

/**
 * `s3://` URI を、実際に開ける短命の署名付き URL に解決する。
 * 未ログイン・認証切れ（401）なら DocumentAuthRequiredError、403 なら DocumentForbiddenError を投げる。
 */
export async function resolveDocumentUrl(sourceUri: string, ctx?: DocumentOpenContext): Promise<string> {
  // ログインの状態を確かめる通信が失敗した時は、ログインが無いとは限らない。ログイン画面へ送ると
  // サインアウトさせるため、通信の失敗として案内する
  const tokenResult = await readIdToken();
  if (tokenResult.status === 'failed') throw new Error(DOCUMENT_NETWORK_MESSAGE);
  if (tokenResult.status === 'signedOut') throw new DocumentAuthRequiredError();
  const token = tokenResult.token;

  const base = process.env.NEXT_PUBLIC_RAG_API_URL || '';
  if (!base) throw new Error(DOCUMENT_ERROR_MESSAGES.config);

  let res: Response;
  try {
    res = await fetch(`${base}/rag/document?uri=${encodeURIComponent(sourceUri)}${contextQuery(ctx)}`, {
      headers: authHeaders(token),
    });
  } catch {
    // 応答が届かなかった。許可された回線の外では、事前の確認の通信（CORS の preflight）が拒まれて
    // 403 が画面に届かず、ここに来る。例外の英語の文（Failed to fetch）は出さない
    throw new Error(DOCUMENT_NETWORK_MESSAGE);
  }

  if (res.status === 401) throw new DocumentAuthRequiredError();
  if (res.status === 403) throw new DocumentForbiddenError();
  if (!res.ok) {
    let errorName: unknown;
    try {
      errorName = (await res.json())?.error;
    } catch {
      /* レスポンスが JSON でない場合（API Gateway の既定の応答など）は状態コードだけで決める */
    }
    throw new Error(documentErrorMessage(res.status, errorName));
  }

  let data: { url?: unknown } | null = null;
  try {
    data = await res.json();
  } catch {
    /* 応答が壊れている時は、下の「URL が無い」と同じ扱いにする */
  }
  if (!data || typeof data.url !== 'string' || !data.url) throw new Error(DOCUMENT_ERROR_MESSAGES.serverError);
  return data.url;
}
