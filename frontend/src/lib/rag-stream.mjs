// 速い回答のストリーミング（POST /rag/query/stream）を読む処理。画面の部品から切り離した純粋な処理と、
// fetch の読み取りだけを置く。設計: docs/design-2026-11-20-rag-streaming.md 3〜5 章。
//
// - 応答は Server-Sent Events の形（`event: 名前` と `data: JSON` と空行）。POST なので EventSource は使わない
// - 画面の状態は「運び方によらず同じイベント」で動かす（reduceStreamEvent）
// - 途中で切れたら届いた分を残し、送り直さない（同じ質問が 2 回保存されるため）

/** 無通信が続いたとみなす行（サーバーが 10 秒おきに送る空のコメント行）は、イベントにしない。 */
const COMMENT_PREFIX = ':';

/**
 * 届いた文字列を順に渡すと、そろったイベントを返す読み取り器を作る。
 * 行やイベントが受信の切れ目で分かれていても、つないでから解釈する。
 * @returns {{ feed: (chunk: string) => Array<{ event: string, data: any }> }}
 */
export function createSseParser() {
  let buffer = '';
  return {
    feed(chunk) {
      buffer += String(chunk || '').replace(/\r\n/g, '\n');
      const events = [];
      let end = buffer.indexOf('\n\n');
      while (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const parsed = parseBlock(block);
        if (parsed) events.push(parsed);
        end = buffer.indexOf('\n\n');
      }
      return events;
    },
  };
}

function parseBlock(block) {
  let name = 'message';
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(COMMENT_PREFIX)) continue;
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length === 0) return null;
  try {
    return { event: name, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null; // 壊れた 1 件は捨てる（残りは読み続ける）
  }
}

/**
 * @typedef {'waiting' | 'accepted' | 'searching' | 'answering' | 'done' | 'error' | 'interrupted' | 'stopped'} StreamPhase
 */

/** 送った直後の状態。 */
export function initialStreamState() {
  return {
    phase: 'waiting',
    sessionId: null,
    modelFromQuestion: null,
    sourceCount: null,
    sources: null,
    text: '',
    result: null,
    error: null,
  };
}

/**
 * イベントを 1 つ受けて、次の状態を返す（元の状態は書き換えない）。
 * 終わった後（done・error・interrupted・stopped）に届いたイベントは無視する。
 */
export function reduceStreamEvent(state, event) {
  if (!state || isFinished(state) || !event) return state;
  const data = event.data || {};
  switch (event.event) {
    case 'stage':
      if (data.key === 'accepted') return { ...state, phase: 'accepted', sessionId: data.sessionId || state.sessionId };
      if (data.key === 'search' && data.state === 'start') return { ...state, phase: 'searching' };
      if (data.key === 'search' && data.state === 'done') {
        return { ...state, sourceCount: typeof data.count === 'number' ? data.count : state.sourceCount };
      }
      if (data.key === 'answer' && data.state === 'start') return { ...state, phase: 'answering' };
      return state;
    case 'context':
      return { ...state, modelFromQuestion: data.modelFromQuestion || null };
    case 'sources':
      return { ...state, sources: data };
    case 'delta':
      return typeof data.text === 'string' ? { ...state, text: state.text + data.text } : state;
    case 'done':
      // done の content が正。delta をつないだものと同じはずだが、食い違えば done に合わせる
      return {
        ...state,
        phase: 'done',
        result: data,
        text: typeof data.content === 'string' ? data.content : state.text,
        sessionId: data.sessionId || state.sessionId,
      };
    case 'error':
      return { ...state, phase: 'error', error: data };
    default:
      return state;
  }
}

/** done を受け取る前に読み取りが終わった（通信が途切れた）。届いた分は残す。 */
export function markInterrupted(state) {
  return isFinished(state) ? state : { ...state, phase: 'interrupted' };
}

/**
 * 応答が返る前に通信が失敗した。質問がサーバーに届いたかどうかは、画面からは分からない。
 * 届いていればサーバーは回答を作って保存するので、同じ質問を自動では送り直さない。
 */
export function markUnconfirmed(state) {
  return isFinished(state) ? state : { ...state, phase: 'unconfirmed' };
}

/** 利用者が「止める」を押した。届いた分は残す。 */
export function markStopped(state) {
  return isFinished(state) ? state : { ...state, phase: 'stopped' };
}

/**
 * 同期の API（POST /rag/query）が、API Gateway の 29 秒の上限で切れた（504）。
 * サーバーは処理を続けて回答を保存するので、失敗として扱わず、同じ質問を自動では送り直さない。
 * sessionId は、読み直せる会話の ID（続きの会話）。新しい会話では画面に ID が無いので null。
 */
export function markTimedOut(state, sessionId = null) {
  return isFinished(state) ? state : { ...state, phase: 'timed_out', sessionId: sessionId || null };
}

/**
 * 読み直した履歴に、この質問への回答が保存されているか。
 *
 * WHY: 回答の件数が増えたかどうかでは見ない。別のタブなどで同じ会話に別の質問の回答が保存されると、
 * 待っている質問の回答がまだ無いのに「届いた」と読んでしまう（2026-11-24 mona の指摘、#255）。
 * 通常チャットは質問と回答を続けて保存するので、「画面がまだ知らない、同じ文面の質問の行」と
 * 「その直後の、画面がまだ知らない回答の行」の組があるときだけ、届いたとみなす。
 *
 * savedMessages は履歴 API の messages（時刻の順）。knownIds は、送る前に画面が持っていた行の id。
 */
export function hasSavedAnswerFor(savedMessages, question, knownIds) {
  const rows = Array.isArray(savedMessages) ? savedMessages : [];
  const known = knownIds instanceof Set ? knownIds : new Set(knownIds || []);
  const wanted = typeof question === 'string' ? question.trim() : '';
  if (!wanted) return false;
  const idOf = (row) => row?.id || row?.messageId;
  const isNew = (row) => !known.has(idOf(row));
  return rows.some((row, index) => {
    if (row?.role !== 'user' || !isNew(row)) return false;
    if (typeof row.content !== 'string' || row.content.trim() !== wanted) return false;
    const next = rows[index + 1];
    return next?.role === 'assistant' && isNew(next);
  });
}

/** API Gateway が統合の制限時間（29 秒）で返す応答か。このとき Lambda は止まらず、回答は保存される。 */
export function isGatewayTimeout(status) {
  return status === 504;
}

export function isFinished(state) {
  return ['done', 'error', 'interrupted', 'stopped', 'unconfirmed', 'timed_out'].includes(state?.phase);
}

/**
 * 進み具合の 1 行（設計 4.4 の文言）。
 * @param {ReturnType<typeof initialStreamState>} state
 * @param {number} [elapsedSeconds] 完了したときに添える秒数
 */
export function streamStatusLabel(state, elapsedSeconds) {
  const count = state?.sourceCount;
  switch (state?.phase) {
    case 'waiting':
    case 'accepted':
      return '質問を受け付けました';
    case 'searching':
      return '資料を探しています';
    case 'answering':
      return typeof count === 'number' && count > 0 ? `${count} 件の資料から回答を作っています` : '回答を作っています';
    case 'done':
    case 'interrupted':
    case 'stopped': {
      if (typeof count !== 'number' || count === 0) return ''; // 見つからない・聞き返しでは出さない
      const seconds = state.phase === 'done' && Number.isFinite(elapsedSeconds)
        ? `・${Math.max(1, Math.round(elapsedSeconds))} 秒` : '';
      return `${count} 件の資料を確認${seconds}`;
    }
    default:
      return '';
  }
}

/** 止めた・途切れたときに回答の下へ出す案内（設計 4.4）。recovering は履歴から読み直している間。 */
export function streamNotice(state, recovering = false) {
  if (state?.phase === 'stopped') return '表示を止めました。回答の続きは、この会話を開き直すと読めます';
  if (state?.phase === 'interrupted') {
    return recovering
      ? '通信が途切れました。回答を読み込み直しています'
      : '回答を最後まで受け取れませんでした。少し待ってから、この会話を開き直してください';
  }
  if (state?.phase === 'unconfirmed') {
    return recovering
      ? '通信が途切れました。質問が届いたかを確かめています'
      : '通信が途切れ、質問が届いたかを確かめられませんでした。会話の一覧に回答が無ければ、もう一度送ってください';
  }
  if (state?.phase === 'timed_out') {
    if (recovering) return '回答の作成に時間がかかっています。保存された回答を読み込んでいます';
    return state.sessionId
      ? '回答を画面で受け取れませんでした。少し待ってから、この会話を開き直してください（同じ質問を送り直す必要はありません）'
      : '回答の作成に時間がかかり、画面に届きませんでした。左の会話の一覧からこの会話を開き直すと、回答を確認できます（同じ質問を送り直す必要はありません）';
  }
  return '';
}

/**
 * POST /rag/query/stream を読み、イベントごとに onEvent を呼ぶ。
 *
 * 戻り値の outcome:
 * - 'done' / 'error'  … 最後のイベントまで届いた
 * - 'interrupted'     … 200 が返った後、done の前に切れた（送り直さない。履歴から読み直す）
 * - 'aborted'         … signal で止めた（利用者の「止める」）
 * - 'unconfirmed'     … 応答が返る前に通信が失敗した。要求が届いたかどうかは分からない
 *                        （本文が届いた後、応答の見出しが返る前に切れることがある）。送り直さない
 * - 'http_error'      … 200 以外が返った（入力の誤り・認証切れなど。status と body を返す）
 *
 * 同期の API でやり直してよいのは、経路が無いと応答で分かったときだけ（isStreamRouteMissing）。
 *
 * SECURITY: token はログに出さない。例外の内容も、呼び出し側へは種類だけを返す。
 *
 * @param {{ url: string, token: string, payload: object, signal?: AbortSignal,
 *           onEvent: (event: { event: string, data: any }) => void, fetchImpl?: typeof fetch }} options
 */
export async function readRagStream({ url, token, payload, signal, onEvent, fetchImpl = fetch }) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    return { outcome: signal?.aborted ? 'aborted' : 'unconfirmed', errorName: error?.name || 'Error' };
  }
  if (response.status !== 200) {
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { outcome: 'http_error', status: response.status, body };
  }
  const contentType = response.headers?.get?.('content-type') || '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    // ストリームになっていない 200（想定外）。本文を done として扱う
    try {
      const data = await response.json();
      onEvent({ event: 'done', data });
      return { outcome: 'done' };
    } catch {
      return { outcome: 'interrupted' };
    }
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = createSseParser();
  let last = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
        onEvent(event);
        if (event.event === 'done' || event.event === 'error') last = event.event;
      }
    }
  } catch {
    if (signal?.aborted) return { outcome: 'aborted' };
    return { outcome: last || 'interrupted' };
  }
  return { outcome: last || 'interrupted' };
}

/**
 * NEXT_PUBLIC_RAG_STREAMING の値から、画面でストリーミングを使う対象を決める（既定はオフ）。
 * - 'on'    … 全員
 * - 'admin' … 管理者だけ（ほかの利用者は今までの同期の回答）
 * - それ以外 … オフ
 * サーバー側の対象（RagStreamingAudience）と合わせる。画面の判定は無駄な呼び出しを避けるためで、
 * 守るのはサーバー側（対象の外には 403 を返す）。
 * @returns {'all' | 'admin' | 'off'}
 */
export function streamingAudience(value) {
  if (value === 'on') return 'all';
  if (value === 'admin') return 'admin';
  return 'off';
}

/** この利用者の画面でストリーミングを使うか。管理者かどうかが分かるまで（isAdmin が false の間）は使わない。 */
export function canUseStreaming(audience, isAdmin) {
  return audience === 'all' || (audience === 'admin' && isAdmin === true);
}

/**
 * 画面の回答 1 件（Message）に重ねる中身を、いまの状態から作る。
 * 資料の一覧は sources が届いた時点で入り、回答の本文はその上に伸びていく。
 * @param {ReturnType<typeof initialStreamState>} state
 * @param {number} [elapsedSeconds]
 * @param {boolean} [recovering] 途切れた後、履歴から読み直している間
 */
export function streamMessagePatch(state, elapsedSeconds, recovering = false) {
  const sources = state.sources || {};
  const result = state.result || {};
  const patch = {
    content: state.text,
    stream: {
      phase: state.phase,
      label: streamStatusLabel(state, elapsedSeconds),
      notice: streamNotice(state, recovering),
    },
  };
  const responseType = result.responseType || (state.sources ? 'pages' : undefined);
  if (responseType) patch.responseType = responseType;
  for (const key of ['pageCandidates', 'sourceDocuments', 'citations', 'clarifyQuestions']) {
    const value = result[key] || sources[key];
    if (value) patch[key] = value;
  }
  return patch;
}

/**
 * ストリームの入口が無い環境（経路が未配備）の応答かどうか。要求は処理されていないので、同期でやり直してよい。
 * API Gateway は、無い経路に 403「Missing Authentication Token」を返す。
 * 404 は、Lambda が返したもの（本文に error がある。例: 会話が見つからない `Session not found`）を除く。
 * Lambda の 404 は要求が届いた上での返事なので、同じ質問を同期へ送り直さない。
 */
export function isStreamRouteMissing(status, body) {
  if (status === 404) return !body?.error;
  return status === 403 && body?.message === 'Missing Authentication Token';
}

/**
 * サーバーが「この利用者はストリーミングの対象の外」と断った応答かどうか（403・code が StreamingNotAllowed）。
 * サーバーは検索も保存もせずに断るので、同期でやり直してよい。
 */
export function isStreamNotAllowed(status, body) {
  return status === 403 && body?.code === 'StreamingNotAllowed';
}
