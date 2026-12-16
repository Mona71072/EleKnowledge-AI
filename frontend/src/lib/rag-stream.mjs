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

/**
 * 検索の段階がこの時間を超えたら、「資料を探しています」に待ちの案内を足す（ミリ秒）。
 * 速い回の検索は 0.5〜4 秒、共有のナレッジベースが止まった後の最初の検索は 11.7〜20.6 秒
 * （docs/decisions-2026-11-19-kb-nextgen-switch.md §4、2026-12-03 の dev 集計）。
 * ストリーミングは検索の段階が画面で分かるので、同期の案内（lib/search-wait-notice.mjs）の
 * 「10 分以上あいた後」の条件は付けない（PR #285 の問い 2 で itai Yes）。
 */
export const STREAM_SEARCH_SLOW_AFTER_MS = 5000;

/**
 * 検索が長いときに足す一文（通常モード）。「20 秒ほど」は共有のナレッジベースの実測。
 */
const STREAM_SEARCH_SLOW_NOTE = 'しばらく使われていなかったときは、最初の検索に 20 秒ほどかかることがあります';

/**
 * 検索が長いときに足す一文（法令モード）。法令のナレッジベースは、間が空いた後に遅くなるかを
 * 計っていないので、秒数を言わない（PR #307 で mona、2026-12-09）。
 */
const STREAM_SEARCH_SLOW_NOTE_LAW = '検索に時間がかかっています';

/**
 * 検索が長いときに、上の一文の後ろへ足す一文（通常・法令で同じ）。待つ間にほかのことをしてよいと伝える。
 * 言うのは「このタブを開いたまま、ほかのタブで作業する」場合だけ（ストリームはそのまま続き、戻れば回答が出ている）。
 * アプリの中の別の会話・画面へ移る場合は言わない。サーバーは走り切って回答を保存するが（設計 5 章）、
 * 新しい会話の最初の質問だと、読み込み直すまで会話の一覧に出ない。
 */
const STREAM_SEARCH_CONTINUES_NOTE = 'このタブを開いたままなら、ほかのタブで作業していても検索は続きます';

/** 送った直後の状態。 */
export function initialStreamState() {
  return {
    phase: 'waiting',
    searchSlow: false,
    searchDone: false,
    sessionId: null,
    modelFromQuestion: null,
    sourceCount: null,
    sources: null,
    text: '',
    result: null,
    error: null,
    // 画面側の計測（createClientTimingRecorder）が使う印。表示には使わない
    accepted: false,
    hadNotice: false,
    answerTextStarted: false,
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
      if (data.key === 'accepted') {
        return { ...state, phase: 'accepted', accepted: true, sessionId: data.sessionId || state.sessionId };
      }
      if (data.key === 'search' && data.state === 'start') return { ...state, phase: 'searching' };
      if (data.key === 'search' && data.state === 'done') {
        // 検索は終わった。画面の段階は、回答を作り始めるまで「資料を探しています」のままだが、
        // 待ちの案内（検索が遅いことの説明）はここで外し、この後は足さない（該当なしの時は answer start が来ない）
        return {
          ...state,
          searchSlow: false,
          searchDone: true,
          sourceCount: typeof data.count === 'number' ? data.count : state.sourceCount,
        };
      }
      if (data.key === 'answer' && data.state === 'start') return { ...state, phase: 'answering' };
      return state;
    case 'context':
      return { ...state, modelFromQuestion: data.modelFromQuestion || null };
    case 'sources':
      return { ...state, sources: data };
    case 'delta': {
      if (typeof data.text !== 'string') return state;
      const next = { ...state, text: state.text + data.text };
      // 注記（機種未指定の注意書きなど、AI が作っていない定型文）は kind: 'notice' が付く。表示は本文と同じくつなぐ。
      // 限界: kind を付けない古い Lambda の間は、注記も生成本文として数える（区別する手がかりが無い）
      if (data.kind === 'notice') next.hadNotice = true;
      else if (data.text) next.answerTextStarted = true;
      return next;
    }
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

/**
 * 検索の段階が長くなった（STREAM_SEARCH_SLOW_AFTER_MS を超えた）。検索の段階でなければ何もしない。
 * 検索が終わった後（search done を受け取った後）も何もしない。回答を作り始めるまで phase は searching のままなので、
 * phase だけで見ると、速く終わった検索の後の待ち（順位づけ・履歴の保存）で案内が出てしまう。
 */
export function markSearchSlow(state) {
  return state?.phase === 'searching' && !state.searchDone ? { ...state, searchSlow: true } : state;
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

/** 画面が送信ごとに作る要求の ID（clientRequestId）の形。サーバーの検証（UUID）と合わせる。 */
const CLIENT_REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * 読み直した履歴に、この送信（clientRequestId）への回答が保存されているか。
 *
 * WHY: 履歴の順序や質問の文面では照合しない。二つの処理の書き込みが交差して
 * 「質問 A → 質問 B → A への回答」の順に保存されることがあり、別のタブから同じ文面を送ることもある
 * （2026-11-25 mona の指摘、#255）。サーバーは要求の clientRequestId を回答の行に保存するので、
 * 同じ ID を持つ回答の行があるときだけ、届いたとみなす。ID の無い行（古い Lambda が保存した行）は数えない。
 *
 * savedMessages は履歴 API の messages。clientRequestId は、その送信で画面が作った ID。
 */
export function hasSavedAnswerFor(savedMessages, clientRequestId) {
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(clientRequestId)) return false;
  const rows = Array.isArray(savedMessages) ? savedMessages : [];
  return rows.some((row) => row?.role === 'assistant' && row.clientRequestId === clientRequestId);
}

/**
 * 「画面の世代」を数える。会話を切り替える・新しい会話を始めるたびに advance() で進める。
 *
 * WHY: 送信の応答（504 など）は、利用者が別の会話へ移った後に返ることがある。送信の時点の世代を
 * 要求の ID と対で覚えておき、応答が返った時に世代が変わっていれば、移動先の画面に案内を足さない・
 * 元の会話へ引き戻さない（#255 レビュー ①）。
 *
 * ID を作った時刻も覚える。画面側の計測（createClientTimingRecorder）は、この時刻を送信の起点にする。
 *
 * @param {() => string} [makeId] 要求の ID（clientRequestId）を作る関数。既定は UUID
 * @param {() => number} [now] 時刻（ミリ秒）。既定は performance.now()
 */
export function createViewTracker(makeId = () => globalThis.crypto.randomUUID(), now = () => globalThis.performance.now()) {
  let generation = 0;
  const issued = new Map();
  const issuedAt = new Map();
  return {
    /** いまの世代。 */
    generation: () => generation,
    /** 画面を別の会話へ移した。前の世代で作った ID は、もう今の画面のものではない。 */
    advance() {
      generation += 1;
      issued.clear();
      issuedAt.clear();
    },
    /** 送信ごとの ID を作り、いまの世代と作った時刻と対で覚える。 */
    issue() {
      const id = makeId();
      issued.set(id, generation);
      issuedAt.set(id, now());
      return id;
    },
    /** この ID を作った時から、画面が同じ会話のままか（覚えていない ID は false）。 */
    isSameView: (id) => issued.get(id) === generation,
    /** この ID を作った時刻（覚えていない ID は null）。 */
    issuedAt: (id) => (issuedAt.has(id) ? issuedAt.get(id) : null),
  };
}

/** 1 回の確認が時間切れになったことを表す値（応答もエラーも返らない GET を、失敗として次の回へ進むため）。 */
const STEP_TIMED_OUT = Symbol('step-timed-out');

/**
 * step と、時間切れの合図（stepDeadline が返す Promise）を競わせる。stepDeadline が無ければ step をそのまま待つ。
 * 時間切れなら STEP_TIMED_OUT を返す。後から届いた step の結果・失敗は捨てる。
 * onTimeout は時間切れの合図が来た時に呼ぶ（step が先に終わっていても呼ばれる。終わった step には影響しない使い方をすること）。
 */
function raceStep(step, stepDeadline, onTimeout) {
  if (!stepDeadline) return step;
  return Promise.race([step, Promise.resolve(stepDeadline()).then(() => {
    onTimeout?.();
    return STEP_TIMED_OUT;
  })]);
}

/**
 * この送信（clientRequestId）への回答が履歴に保存されるのを待ち、見つかったら会話を読み込み直す。
 *
 * - 読み込み直し（reload）は 'ok' / 'failed' / 'auth' を返す。'failed' なら成功とみなさず次の回でやり直す
 *   （#255 レビュー ③）。'auth'（認証切れ。画面はログインへ進めている）ならその場で終わる
 * - 履歴の取得・読み込み直しが応答もエラーも返さないときは、stepDeadline で失敗とみなし次の回へ進む
 *   （回数の上限が進まず、読み直しが終わらないのを防ぐ）
 * - reload には「この回は時間切れで打ち切られたか」を返す関数を渡す。時間切れになった時点で true に変わる
 *   （次の回の読み込み直しが始まるまでの間に遅れて返った GET を、画面に反映させないため）
 * - 待っている間に画面が手放したら（isCurrent が false）、何もせずに終わる
 * - 回数が尽きたら 'gave_up'（呼び出し側が「読み直せなかった」の案内を出す）
 * - isExpired が true を返したら、回数が残っていても 'gave_up' で終わる（1 回ごとの時間切れが続くと、
 *   回数 × 時間切れの分だけ長引き、その間ずっと送信欄が止まるのを防ぐ全体の期限）
 *
 * @param {{ clientRequestId: unknown, attempts: number, wait: () => Promise<unknown>, isCurrent: () => boolean,
 *           fetchHistory: () => Promise<unknown>,
 *           reload: (isAbandoned: () => boolean) => Promise<'ok' | 'failed' | 'auth'>,
 *           isAuthError: (err: unknown) => boolean, stepDeadline?: () => Promise<unknown>,
 *           isExpired?: () => boolean }} options
 * @returns {Promise<'recovered' | 'gave_up' | 'left' | 'auth'>}
 */
export async function recoverSavedAnswer({
  clientRequestId, attempts, wait, isCurrent, fetchHistory, reload, isAuthError, stepDeadline, isExpired,
}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await wait();
    if (!isCurrent()) return 'left';
    if (isExpired?.()) break;
    try {
      const savedMessages = await raceStep(fetchHistory(), stepDeadline);
      if (!isCurrent()) return 'left';
      if (savedMessages !== STEP_TIMED_OUT && hasSavedAnswerFor(savedMessages, clientRequestId)) {
        let abandoned = false;
        const reloaded = await raceStep(reload(() => abandoned), stepDeadline, () => { abandoned = true; });
        if (!isCurrent()) return 'left';
        if (reloaded === 'ok') return 'recovered';
        if (reloaded === 'auth') return 'auth';
      }
      // 回答がまだ無い・時間切れ・読み込み直しが失敗した: 次の回で読み直す
    } catch (err) {
      if (!isCurrent()) return 'left';
      if (isAuthError(err)) return 'auth';
      // 一時的な失敗は次の回で読み直す
    }
  }
  return isCurrent() ? 'gave_up' : 'left';
}

/**
 * 新しい会話の回答が画面に届かなかったとき、会話の一覧を一定の間確かめ直す（#255 レビュー ④）。
 *
 * 新しい会話の ID は画面に無いので、どの会話かは当てにいかない。確認のたびに、画面へ反映していない
 * 会話が出たら画面の一覧を新しくし、実際に画面へ反映した ID を記録して、期限まで確認を続ける（別のタブで作った会話が先に出ても、
 * 今回の会話が後から出たときに拾うため）。途中の確認は listSessionIds で一覧の ID だけを見る
 * （毎回画面の一覧を読み込み直すと「読み込み中」がちらつくため）。
 * refresh は画面に反映した ID の配列を返す。'failed' / 'skipped'・例外・時間切れは次の回で再試行し、'auth' は終了する。
 *
 * shouldContinue（省ける）は、次の確認を始めてよいか。false なら、次の確認を始めずに finished で終える。
 * 始めた確認の結果は、その間に false になっても反映する（期限の直前に始めた確認が、期限の後に返った時に捨てないため）。
 *
 * @param {{ attempts: number, wait: () => Promise<unknown>, isCurrent: () => boolean,
 *           listSessionIds: () => Promise<unknown[]>, refresh: () => Promise<readonly string[] | 'failed' | 'auth' | 'skipped'>,
 *           isAuthError: (err: unknown) => boolean, stepDeadline?: () => Promise<unknown>,
 *           shouldContinue?: () => boolean }} options
 * @returns {Promise<{ outcome: 'finished' | 'left' | 'auth', refreshes: number }>}
 *   finished は期限まで確かめ終えた、left は画面が別の会話へ移った、auth は認証切れ。
 *   refreshes は画面の一覧を更新しようとした回数（すぐの 1 回を含む）
 */
export async function refreshSessionsWhileWaiting({
  attempts, wait, isCurrent, listSessionIds, refresh, isAuthError, stepDeadline, shouldContinue,
}) {
  // seen は画面へ実際に反映した ID だけにする。部分更新・失敗した ID は次の回でも拾う。
  const seen = new Set();
  let refreshNeeded = false;
  let refreshes = 0;
  const readIds = async () => {
    const ids = await raceStep(listSessionIds(), stepDeadline);
    if (ids === STEP_TIMED_OUT) throw new Error('session list timed out');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  };
  const refreshList = async () => {
    refreshes += 1;
    try {
      const result = await raceStep(refresh(), stepDeadline);
      if (result === STEP_TIMED_OUT || result === 'failed' || result === 'skipped') return 'retry';
      if (result === 'auth') return 'auth';
      if (!Array.isArray(result)) return 'retry';
      for (const id of result) {
        if (typeof id !== 'string') continue;
        seen.add(id);
      }
      return 'refreshed';
    } catch (err) {
      if (isAuthError(err)) return 'auth';
      return 'retry';
    }
  };

  // 初回refresh自体が一覧取得と認証切れ確認を兼ねる。送信ごとの余分なID取得は行わない。
  if (!isCurrent()) return { outcome: 'left', refreshes };
  const firstRefresh = await refreshList(); // すぐ 1 回は画面の一覧を新しくする
  if (firstRefresh === 'auth') return { outcome: 'auth', refreshes };
  refreshNeeded = firstRefresh === 'retry';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await wait();
    if (!isCurrent()) return { outcome: 'left', refreshes };
    if (shouldContinue && !shouldContinue()) return { outcome: 'finished', refreshes };
    let ids;
    try {
      ids = await readIds();
    } catch (err) {
      if (!isCurrent()) return { outcome: 'left', refreshes };
      if (isAuthError(err)) return { outcome: 'auth', refreshes };
      // 一覧が一時的に失敗しても、画面更新自体に失敗していれば次の回で再試行する。
      if (refreshNeeded) {
        const refreshed = await refreshList();
        if (refreshed === 'auth') return { outcome: 'auth', refreshes };
        refreshNeeded = refreshed === 'retry';
      }
      continue;
    }
    if (!isCurrent()) return { outcome: 'left', refreshes };
    const foundUnseenId = ids.some((id) => !seen.has(id));
    if (refreshNeeded || foundUnseenId) {
      const refreshed = await refreshList();
      if (refreshed === 'auth') return { outcome: 'auth', refreshes };
      refreshNeeded = refreshed === 'retry';
    }
  }
  return { outcome: isCurrent() ? 'finished' : 'left', refreshes };
}

/** API Gateway が統合の制限時間（29 秒）で返す応答か。このとき Lambda は止まらず、回答は保存される。 */
export function isGatewayTimeout(status) {
  return status === 504;
}

export function isFinished(state) {
  return ['done', 'error', 'interrupted', 'stopped', 'unconfirmed', 'timed_out'].includes(state?.phase);
}

/**
 * 進み具合の文言のうち、モードで変わる語（設計 4.4・10.4 L5）。
 * 法令チャットの画面は条文の一覧を出すので、「資料」ではなく「条文」と言う。ほかの文言は通常と同じ。
 */
const STATUS_WORDS = {
  normal: { searching: '資料を探しています', unit: '資料', slowNote: STREAM_SEARCH_SLOW_NOTE },
  law: { searching: '法令を探しています', unit: '条文', slowNote: STREAM_SEARCH_SLOW_NOTE_LAW },
};

/**
 * 進み具合の 1 行（設計 4.4 の文言。法令モードは 10.4 L5）。
 * @param {ReturnType<typeof initialStreamState>} state
 * @param {number} [elapsedSeconds] 完了したときに添える秒数
 * @param {'normal' | 'law'} [mode] チャットのモード（既定は通常）
 */
export function streamStatusLabel(state, elapsedSeconds, mode = 'normal') {
  const count = state?.sourceCount;
  const words = STATUS_WORDS[mode] || STATUS_WORDS.normal;
  switch (state?.phase) {
    case 'waiting':
    case 'accepted':
      return '質問を受け付けました';
    case 'searching':
      // 待ちの案内は、検索が長くなった時（searchSlow）だけ足す。法令は秒数を言わない文にする（法令の KB で遅くなるかは未確認。速ければ出ない）
      return state.searchSlow ? `${words.searching}。${words.slowNote}。${STREAM_SEARCH_CONTINUES_NOTE}` : words.searching;
    case 'answering':
      return typeof count === 'number' && count > 0 ? `${count} 件の${words.unit}から回答を作っています` : '回答を作っています';
    case 'done':
    case 'interrupted':
    case 'stopped': {
      if (typeof count !== 'number' || count === 0) return ''; // 見つからない・聞き返しでは出さない
      const seconds = state.phase === 'done' && Number.isFinite(elapsedSeconds)
        ? `・${Math.max(1, Math.round(elapsedSeconds))} 秒` : '';
      return `${count} 件の${words.unit}を確認${seconds}`;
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
    // 確認できるまで同じ質問を送り直さないよう、送り直しは勧めない（文言は 2026-11-25 mona の指定、#255）
    if (recovering) return '回答の作成に時間がかかっています。保存された回答を確認しています';
    return state.sessionId
      ? '回答が画面に届きませんでした。少し待ってからこの会話を開き直し、回答が保存されているか確認してください'
      : '回答が画面に届きませんでした。少し待ってから、左の会話一覧に今回の会話があるか確認してください';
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
 * NEXT_PUBLIC_RAG_STREAMING（法令モードは NEXT_PUBLIC_RAG_STREAMING_LAW）の値から、
 * 画面でストリーミングを使う対象を決める（既定はオフ）。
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
 * このモードの質問をストリーミングで送るか（設計 10.4 L1・L2）。
 * - 通常モード … NEXT_PUBLIC_RAG_STREAMING の対象（audiences.normal）
 * - 法令モード … それに加えて NEXT_PUBLIC_RAG_STREAMING_LAW の対象（audiences.law。未設定はオフ）
 * - ほかのモード … 使わない
 * サーバーも同じく「通常の対象」かつ「法令の対象」のときだけ法令のストリームを受ける。
 * @param {string} mode
 * @param {{ normal: 'all' | 'admin' | 'off', law: 'all' | 'admin' | 'off' }} audiences
 * @param {boolean} isAdmin
 */
export function canStreamMode(mode, audiences, isAdmin) {
  if (!canUseStreaming(audiences?.normal, isAdmin)) return false;
  if (mode === 'normal') return true;
  if (mode === 'law') return canUseStreaming(audiences?.law, isAdmin);
  return false;
}

/**
 * 画面の回答 1 件（Message）に重ねる中身を、いまの状態から作る。
 * 資料の一覧は sources が届いた時点で入り、回答の本文はその上に伸びていく。
 * @param {ReturnType<typeof initialStreamState>} state
 * @param {number} [elapsedSeconds]
 * @param {boolean} [recovering] 途切れた後、履歴から読み直している間
 * @param {'normal' | 'law'} [mode] チャットのモード（進み具合の文言だけが変わる）
 */
export function streamMessagePatch(state, elapsedSeconds, recovering = false, mode = 'normal') {
  const sources = state.sources || {};
  const result = state.result || {};
  const patch = {
    content: state.text,
    stream: {
      phase: state.phase,
      label: streamStatusLabel(state, elapsedSeconds, mode),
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

// --- 画面側の計測（利用者が画面で待つ時間。POST /chat/client-timing） ---

/** 1 つの時点として送れる上限（ミリ秒）。サーバーの検証（0〜600000 の整数）と合わせる。 */
const CLIENT_TIMING_MAX_MS = 600000;
const CLIENT_TIMING_OUTCOMES = ['done', 'interrupted', 'unconfirmed', 'stopped', 'fallback', 'error'];
const CLIENT_TIMING_RESPONSE_TYPES = ['pages', 'clarify', 'not_found'];

/**
 * NEXT_PUBLIC_RAG_CLIENT_TIMING の値から、画面側の計測を送るかを決める（既定はオフ）。
 * 'on' のときだけ送る。受け口（POST /chat/client-timing）の配備より前にオンにすると、API の 4xx のアラームが鳴る。
 */
export function clientTimingEnabled(value) {
  return value === 'on';
}

/**
 * 1 回の送信の時点を、起点（startedAt。issueRequestId を呼んだ時刻）からのミリ秒で覚える。
 * 同じ時点は最初の 1 回だけ覚える。「画面に描かれた時点」は、そのイベントを反映する描画の処理
 * （setMessages）を呼んだ時刻で近似する（React が実際に画面へ反映するのはその直後）。
 * @param {number} startedAt 起点の時刻（ミリ秒）
 * @param {() => number} [now] 時刻（ミリ秒）。既定は performance.now()
 */
export function createClientTimingRecorder(startedAt, now = () => globalThis.performance.now()) {
  const marks = {};
  const mark = (name) => {
    if (!(name in marks)) marks[name] = now() - startedAt;
  };
  return {
    /** 時点を覚える（'httpStart' / 'accepted' / 'firstAnswerText' / 'done'）。 */
    mark,
    /**
     * いまの状態を画面に描いた。受付・生成本文の最初の文字・全文（done）が、この描画で初めて出たなら覚える。
     * done は応答の接続が終わった時点ではなく、done を反映した最初の描画の時点にする（終端が遅れても全文は出ている）。
     */
    markRendered(state) {
      if (state?.accepted) mark('accepted');
      if (state?.answerTextStarted) mark('firstAnswerText');
      if (state?.phase === 'done') mark('done');
    },
    /** 覚えた時点の写し。 */
    marks: () => ({ ...marks }),
  };
}

function timingMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= 0 && rounded <= CLIENT_TIMING_MAX_MS ? rounded + 0 : null; // + 0 で -0 を 0 にする
}

/**
 * POST /chat/client-timing へ送る本文を作る。決めたキーだけを入れる（質問文・回答・sessionId・userId は入れない）。
 * 時点は整数のミリ秒（小数はサーバーが 400 を返すので丸める）。測れなかった・範囲外は null。
 * 送れない入力（ID が UUID でない・outcome が決めた値でない）なら null を返す（送らない）。
 * @param {{ clientRequestId: unknown, outcome: string, responseType?: unknown, hadNotice?: unknown,
 *           marks?: Record<string, number> }} input
 */
export function buildClientTimingBody({ clientRequestId, outcome, responseType = null, hadNotice = false, marks = {} }) {
  if (typeof clientRequestId !== 'string' || !CLIENT_REQUEST_ID_PATTERN.test(clientRequestId)) return null;
  if (!CLIENT_TIMING_OUTCOMES.includes(outcome)) return null;
  return {
    clientRequestId,
    transport: 'stream',
    outcome,
    responseType: CLIENT_TIMING_RESPONSE_TYPES.includes(responseType) ? responseType : null,
    hadNotice: hadNotice === true,
    httpStartMs: timingMs(marks.httpStart),
    acceptedMs: timingMs(marks.accepted),
    firstAnswerTextMs: timingMs(marks.firstAnswerText),
    doneMs: timingMs(marks.done),
  };
}

/**
 * 計測を送る。投げっぱなしで、失敗・例外・200 以外はすべて捨てる（回答の表示に影響させない。再送しない）。
 * 画面を閉じる途中でも届くよう keepalive を付ける。
 * SECURITY: token は Authorization だけに入れ、ログに出さない。
 * @param {{ url: string, token: string, body: object, fetchImpl?: typeof fetch }} options
 */
export function sendClientTiming({ url, token, body, fetchImpl = globalThis.fetch }) {
  try {
    const sent = fetchImpl(url, {
      method: 'POST',
      keepalive: true,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    Promise.resolve(sent).catch(() => undefined);
  } catch {
    // 送れなくても何もしない
  }
}

// 新しい会話の見張り（全部のチャットに共通）。hook は、ほかの道具と同じくここから取る
export * from './new-conversation-watch.mjs';
