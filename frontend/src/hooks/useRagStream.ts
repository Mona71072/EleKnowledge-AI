'use client';

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import axios from 'axios';
import type { ChatMode, Message } from '@/types/chat';
import {
  NEW_CONVERSATION_WATCH_INTERVAL_MS, STREAM_SEARCH_SLOW_AFTER_MS,
  browserSessionStorage, buildClientTimingBody, clientTimingEnabled, createClientTimingRecorder, sendClientTiming,
  type ClientTimingOutcome,
  createNewConversationTracker, createViewTracker, initialStreamState, isGatewayTimeout, isStreamNotAllowed, isStreamRouteMissing, markInterrupted,
  markSearchSlow, markStopped,
  markTimedOut, markUnconfirmed,
  readRagStream, recoverSavedAnswer, reduceStreamEvent, refreshSessionsWhileWaiting, streamMessagePatch,
  type NewConversationTracker, type SessionLoadResult,
  type SessionListRefreshResult,
} from '@/lib/rag-stream.mjs';
import { chatStreamErrorEventMessage, chatStreamHttpErrorMessage } from '@/lib/chat-send-error.mjs';

export type { SessionLoadResult };

// 途切れた回答を履歴から読み直す間隔と回数（2 秒おきに最大 60 秒）
const RECOVERY_INTERVAL_MS = 2000;
const RECOVERY_ATTEMPTS = 30;
// 新しい会話の回答が届かなかったとき、会話の一覧を確かめ直す間隔と回数（5 秒おきに最大 60 秒）
/** 手放した新しい会話の確かめ直しの回数の上限。終わりは期限（送信から 120 秒）で決める。端末の時計が狂っていても止めるための歯止め */
const NEW_CONVERSATION_WATCH_MAX_ATTEMPTS = 240;
const SESSION_LIST_REFRESH_INTERVAL_MS = 5000;
const SESSION_LIST_REFRESH_ATTEMPTS = 12;
// hook が自分で出す GET（履歴・会話一覧の ID）の上限。応答もエラーも返らないとき、読み直しが止まらないようにする
const REQUEST_TIMEOUT_MS = 10000;
// 1 回の確認（GET・画面に出すための読み込み直し）を失敗とみなすまでの時間。axios の上限より少し長くする
const STEP_TIMEOUT_MS = 12000;
// 読み直し全体の期限。確認が毎回時間切れになっても、ここで「読み直せなかった」に替えて送信欄を戻す。
// 期限を見るのは次の確認を始める前だけ。始めた確認（履歴の GET と読み込み直し、それぞれ 12 秒まで）は最後まで待つので、
// 送信欄が戻るのは最長でおよそ 2 分後（90 + 12 + 12 + 2 秒）
const RECOVERY_TOTAL_LIMIT_MS = 90000;

// 画面側の計測（利用者が画面で待つ時間）を送るか。'on' のときだけ（既定はオフ。受け口の配備の後でオンにする）
const CLIENT_TIMING_ENABLED = clientTimingEnabled(process.env.NEXT_PUBLIC_RAG_CLIENT_TIMING);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isUnauthorizedFailure = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const failure = err as { status?: unknown; response?: { status?: unknown } };
  return failure.status === 401 || failure.response?.status === 401;
};

export interface RagStreamOptions {
  apiUrl: string;
  chatApiUrl: string;
  ragMode: ChatMode;
  messages: Message[];
  setMessages: Dispatch<SetStateAction<Message[]>>;
  currentSession: string | null;
  setCurrentSession: (sessionId: string) => void;
  setError: (message: string) => void;
  setLoading: (loading: boolean) => void;
  getAuthToken: () => Promise<string>;
  handleAuthenticationError: (err: unknown) => boolean;
  fetchSessions: (mode?: ChatMode, shouldApply?: () => boolean) => Promise<SessionListRefreshResult>;
  /**
   * 会話を読み込み直す。画面へ反映できたら 'ok'、反映しなかったら 'failed'（失敗・後の呼び出しに追い越された）、
   * 認証切れは 'auth'（画面がログインへ進める）。
   * stillWanted は読み直しからの呼び出しで渡す「この読み込み直しはまだ有効か」。渡されたら一時的な失敗でもエラーを出さず、
   * 応答が返った時に false なら（読み直しが終わった・手放された・次の回の読み込み直しが始まった）、何も反映せず 'failed'
   */
  fetchSessionMessages: (sessionId: string, mode?: ChatMode, stillWanted?: () => boolean, expectedClientRequestId?: unknown) => Promise<SessionLoadResult>;
  /** 質問から読み取った機種が届いたとき（未選択なら「機種」に入れる処理は画面側が持つ） */
  onModelFromQuestion: (model: unknown) => void;
  /** 回答が最後まで届いたとき、回答の種類を伝える（待ちの案内が「前に検索した回答が返った時刻」を覚えるのに使う） */
  onAnswered?: (responseType: string | undefined) => void;
}

/**
 * 通常モード・法令モードの回答を、届いた順に出す（POST /rag/query/stream）。
 * 設計: docs/design-2026-11-20-rag-streaming.md（法令モードは 10 章）。
 *
 * - 回答は会話の一覧（messages）の 1 件として持ち、届くたびに中身を重ねる。資料の一覧が先に入り、本文がその上に伸びる
 * - 「止める」は表示を止めるだけ。途切れたときは届いた分を残し、履歴から読み直す
 * - 同じ質問は送り直さない（サーバーは走り切って保存するので、送り直すと 2 回保存される）
 * - 履歴から読み直している間は recovering が true。画面はその間、同じ会話で次の質問を送らせない（#255 レビュー ②）
 */
export function useRagStream(options: RagStreamOptions) {
  const [streamActive, setStreamActive] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [view] = useState(() => createViewTracker());
  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef<string | null>(null);
  const recoveryRef = useRef<string | null>(null);
  const ownReloadRef = useRef(false);
  // いちばん新しい描画の options。会話を離れる時（detachStream）は、前の描画で作った関数から呼ばれることがあるので、
  // 「いま会話が確定しているか」「いまどのモードの一覧を出しているか」はここから読む
  const latestRef = useRef(options);
  useEffect(() => { latestRef.current = options; });
  const newConversationRef = useRef<NewConversationTracker | null>(null);
  // 会話が画面で確定した（回答が届いた・保存済みの会話を開いた）ら、画面にいる送信は確かめ直さなくてよい。同期の送信・
  // じっくり調べるは画面の側で会話を確定させるので、ここで拾う（印は、この画面で付けた時にだけある）
  useEffect(() => { if (options.currentSession) newConversationRef.current?.settle(); }, [options.currentSession]);
  // 確かめ直しは、チャットの画面がある間だけ動かす（画面を開き直した時は、新しい画面が印から続ける）
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  const watchingRef = useRef<Set<ChatMode>>(new Set());
  /** 「新しい会話で質問を送った」印（lib/new-conversation-watch.mjs）。チャットの画面を開き直しても続くよう、タブに置く */
  const newConversation = (): NewConversationTracker => {
    if (!newConversationRef.current) newConversationRef.current = createNewConversationTracker({ storage: browserSessionStorage() });
    return newConversationRef.current;
  };

  /** 会話の一覧の ID だけを読む（画面の一覧は読み込み直さない） */
  const listSessionIds = async (mode: ChatMode, shouldRequest: () => boolean = () => true): Promise<unknown[]> => {
    if (!shouldRequest()) return [];
    const token = await latestRef.current.getAuthToken();
    if (!shouldRequest()) return [];
    const response = await axios.get(`${latestRef.current.chatApiUrl}/chat/sessions`, {
      params: { mode },
      timeout: REQUEST_TIMEOUT_MS,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    const sessions: unknown[] = Array.isArray(response.data?.sessions) ? response.data.sessions : [];
    return sessions.map((session) => (session as { sessionId?: unknown } | null)?.sessionId);
  };

  /**
   * 新しい会話で質問を送ったまま、回答が届く前に画面がその会話を手放したら、会話の一覧を期限まで確かめ直す。
   * サーバーは走り切って会話を保存するが、保存は手放した後なので、確かめ直さないと一覧に出ない。
   * 通常・法令・じっくり調べるのどの送信にも共通（送信は issueRequestId、離れる時は detachStream を必ず通る）。
   * チャットの画面を開き直した時（ほかの画面から戻った・読み込み直した）は、画面が resumeNewConversationWatch を呼ぶ。
   * 確かめ直しは、モードごとに 1 本。走っている間に手放した送信が増えたら、延びた期限まで同じ 1 本が続ける。
   * 確かめ直す対象があれば true。
   */
  const watchWaitingConversations = (waiting: ReturnType<NewConversationTracker['waiting']>): boolean => {
    const tracker = newConversation();
    for (const { scope } of waiting) {
      if (scope !== 'normal' && scope !== 'law') continue;
      const mode: ChatMode = scope;
      if (watchingRef.current.has(mode)) continue;
      watchingRef.current.add(mode);
      const isVisibleMode = () => aliveRef.current && latestRef.current.ragMode === mode;
      void refreshSessionsWhileWaiting({
        attempts: NEW_CONVERSATION_WATCH_MAX_ATTEMPTS,
        wait: () => sleep(NEW_CONVERSATION_WATCH_INTERVAL_MS),
        // 画面を別の会話へ移しても止めない（移した後に保存される会話を拾うための確かめ直し）。
        // 止めるのは、チャットの画面が無くなった時と、期限（送信から 120 秒）を過ぎた時。期限は、次の確認を始めるかどうか
        // だけに使う（期限の直前に始めた確認の結果は、期限の後に返っても一覧に反映する）
        isCurrent: () => aliveRef.current,
        shouldContinue: () => tracker.waiting().some((item) => item.scope === mode),
        listSessionIds: () => listSessionIds(mode, () => aliveRef.current),
        // 画面が別のモードの一覧を出している間は、一覧を入れ替えない（モードを戻した時に、画面が読み込み直す）
        refresh: async () => {
          if (!isVisibleMode()) return 'skipped';
          return latestRef.current.fetchSessions(mode, isVisibleMode);
        },
        // 表示中のモードの401はログイン処理へ渡す。別モードの401はこの見張りだけ終了し、画面には触れない。
        isAuthError: (err) => isVisibleMode()
          ? latestRef.current.handleAuthenticationError(err)
          : isUnauthorizedFailure(err),
        stepDeadline: () => sleep(STEP_TIMEOUT_MS),
      }).catch(() => undefined).finally(() => { watchingRef.current.delete(mode); });
    }
    return waiting.length > 0;
  };

  const watchLeftConversations = (): boolean => watchWaitingConversations(newConversation().leave());

  /** 表示中のストリームと読み直しを手放す（別の会話へ移る・新しい会話を始める）。サーバーは走り切って回答を保存する */
  const detachStream = () => {
    // 読み直しが見つけた回答を出すために会話を読み込み直すとき（fetchSessionMessages が最初に呼ぶ）は、手放さない
    if (ownReloadRef.current) return;
    // 会話が画面で確定していれば、確かめ直すものは無い。確定する前に離れるなら、一覧を確かめ直す
    if (latestRef.current.currentSession) newConversation().settle();
    else watchLeftConversations();
    view.advance();
    runRef.current = null;
    recoveryRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamActive(false);
    setRecovering(false);
  };

  /** 「止める」。表示を止めるだけで、回答は履歴に残る */
  const stopStream = () => {
    abortRef.current?.abort();
  };

  /**
   * 送信ごとの要求の ID（clientRequestId）を作る。送信の時点の画面の世代と対で覚える（#255 レビュー ①）。
   * どのモードの送信も、送る前にここを通る。新しい会話での送信なら、その印を付ける（離れた時に一覧を確かめ直すため）
   */
  const issueRequestId = () => {
    if (latestRef.current.currentSession) newConversation().settle();
    else {
      const tracker = newConversation();
      const mode = latestRef.current.ragMode;
      // 同じ一覧で次の新しい会話を送る時、前の送信がまだ未確定なら、先に手放して見張り対象にする。
      tracker.leave(mode);
      tracker.note(mode);
      // 同じ新しい会話を続けて送る時、前の送信がまだ未確定なら、期限までの一覧確認を続ける。
      // waiting() は今の送信を手放さないので、画面にいる新しい送信まで誤って「手放した」扱いにしない。
      watchWaitingConversations(tracker.waiting());
    }
    return view.issue();
  };

  /**
   * この送信（clientRequestId）への回答が保存されたら、会話を読み込み直す。
   * 履歴の順序や質問の文面では照合しない（別の処理・別のタブの回答で「届いた」と読まない）。
   * ID の付いた回答が見つからないまま回数が尽きたら false（呼び出し側が、開き直す案内を出す）。
   * 読み込み直しが失敗したら、次の回でやり直す（#255 レビュー ③）。
   * 読み直している間は recovering を true にし、どの出口でも（見つかった・尽きた・手放した・認証切れ・例外）戻す。
   */
  const recoverAnswer = async (
    sessionId: string, clientRequestId: unknown, runId: string, isCurrent: () => boolean, mode: ChatMode = 'normal',
  ): Promise<boolean> => {
    recoveryRef.current = runId;
    setRecovering(true);
    const startedAt = performance.now();
    let reloadCount = 0;
    try {
      const outcome = await recoverSavedAnswer({
        clientRequestId,
        attempts: RECOVERY_ATTEMPTS,
        wait: () => sleep(RECOVERY_INTERVAL_MS),
        isCurrent,
        fetchHistory: async () => {
          const token = await options.getAuthToken();
          const response = await axios.get(`${options.chatApiUrl}/chat/sessions/${sessionId}/messages`, {
            params: { mode },
            timeout: REQUEST_TIMEOUT_MS,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          });
          return response.data.messages;
        },
        reload: async (isAbandoned) => {
          let pending: Promise<SessionLoadResult>;
          reloadCount += 1;
          const thisReload = reloadCount;
          // この回の読み込み直しが有効なのは、同じ読み直しが続いていて、この回が最新で、時間切れで打ち切られていない間だけ。
          // 時間切れの後に遅れて返った GET は、次の回を待っている間でも画面に反映しない（200 でも 401 でも）。
          // 読み直しの終わった後に送った次の質問を、一覧ごと消さないようにもする
          const stillWanted = () => recoveryRef.current === runId && thisReload === reloadCount && !isAbandoned();
          ownReloadRef.current = true;
          try {
            // fetchSessionMessages は、最初の await より前に detachStream を呼ぶ。その呼び出しだけを読み直し自身のものとみなす。
            // 途中の一時的な失敗ではエラーを出さない（回数を使い切ったときの「読み直せなかった」の案内に任せる）
            pending = options.fetchSessionMessages(sessionId, mode, stillWanted, clientRequestId);
          } finally {
            ownReloadRef.current = false;
          }
          const reloaded = await pending;
          if (reloaded === 'ok') void options.fetchSessions(mode);
          return reloaded;
        },
        isAuthError: options.handleAuthenticationError,
        stepDeadline: () => sleep(STEP_TIMEOUT_MS),
        isExpired: () => performance.now() - startedAt > RECOVERY_TOTAL_LIMIT_MS,
      });
      return outcome !== 'gave_up';
    } finally {
      if (recoveryRef.current === runId) {
        recoveryRef.current = null;
        setRecovering(false);
      }
    }
  };

  /**
   * 新しい会話の回答が画面に届かなかったとき（会話の ID が画面に無い）。会話の一覧を一定の間確かめ直し、
   * 新しい会話が出るたびに画面の一覧を新しくする。画面を別の会話へ移したら止める（#255 レビュー ④）。
   */
  const refreshSessionList = async (mode: ChatMode) => {
    // 送信の入口（issueRequestId）で印を付けた送信なら、手放した会話と同じ確かめ直し（送信から 120 秒まで。別の会話へ
    // 移っても続ける）に任せる。印が無い時だけ、下の、画面に結び付いた確かめ直しを使う
    if (watchLeftConversations()) return;
    const generation = view.generation();
    await refreshSessionsWhileWaiting({
      attempts: SESSION_LIST_REFRESH_ATTEMPTS,
      wait: () => sleep(SESSION_LIST_REFRESH_INTERVAL_MS),
      isCurrent: () => view.generation() === generation,
      listSessionIds: () => listSessionIds(mode),
      refresh: () => options.fetchSessions(mode, () => view.generation() === generation),
      isAuthError: options.handleAuthenticationError,
      stepDeadline: () => sleep(STEP_TIMEOUT_MS),
    });
  };

  /**
   * 質問を送り、届いた順に画面へ出す。
   * 'fallback' を返すのは、経路が無い・対象の外と応答で分かったときだけ（呼び出し側は同期でやり直してよい）。
   * 応答が返る前の通信の失敗では返さない。質問が届いていることがあり、送り直すと回答と履歴が二重になる。
   * 'rejected' を返すのは、4xx で断られたとき（受け付けられていない。呼び出し側は質問を入力欄に戻してよい）。
   */
  const runStream = async (
    payload: object, token: string, userMessageId: string,
  ): Promise<'handled' | 'fallback' | 'rejected'> => {
    const { setMessages, currentSession } = options;
    // 送ったときのモード。途中で画面のモードが変わっても、文言と読み直しはこのモードで行う
    const mode = options.ragMode;
    const localId = `stream-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const startedAt = performance.now();
    const clientRequestId = (payload as { clientRequestId?: unknown }).clientRequestId;
    let state = initialStreamState();
    let frame = 0;
    let searchSlowTimer: ReturnType<typeof setTimeout> | null = null;
    abortRef.current = controller;
    runRef.current = localId;
    setStreamActive(true);
    const isCurrent = () => runRef.current === localId;
    const elapsed = () => (performance.now() - startedAt) / 1000;
    // 画面側の計測。起点は issueRequestId() を呼んだ時刻（画面で送信の処理を始めた時点）。起点が分からなければ測らない
    const timingOrigin = CLIENT_TIMING_ENABLED ? view.issuedAt(clientRequestId) : null;
    const timing = timingOrigin === null ? null : createClientTimingRecorder(timingOrigin);
    let timingSent = false;
    /** 結果が決まった時に 1 回だけ送る（投げっぱなし）。手放された実行（別の会話へ移った）は送らない */
    const reportTiming = (result: ClientTimingOutcome, responseType: unknown = null) => {
      if (!timing || timingSent || !isCurrent()) return;
      timingSent = true;
      const body = buildClientTimingBody({
        clientRequestId,
        outcome: result,
        responseType,
        hadNotice: state.hadNotice,
        marks: result === 'fallback' ? {} : timing.marks(), // 同期へ切り替える時は、どの時点も測っていない扱い
      });
      if (body) sendClientTiming({ url: `${options.chatApiUrl}/chat/client-timing`, token, body });
    };
    const render = (recovering = false) => {
      if (!isCurrent()) return;
      const patch = streamMessagePatch(state, elapsed(), recovering, mode);
      setMessages((previous) => previous.map((m) => (m.clientKey === localId ? { ...m, ...patch } : m)));
      // 「画面に描かれた時点」は、描画の処理（setMessages）を呼んだ時刻で近似する（React の反映はその直後）
      timing?.markRendered(state);
    };
    const removePlaceholder = () => setMessages((previous) => previous.filter((m) => m.clientKey !== localId));
    setMessages((previous) => [...previous, {
      id: localId, clientKey: localId, role: 'assistant', timestamp: new Date().toISOString(),
      ...streamMessagePatch(state, 0, false, mode),
    }]);
    try {
      timing?.mark('httpStart'); // readRagStream は、最初の await より前に fetch を呼ぶ
      const outcome = await readRagStream({
        url: `${options.apiUrl}/rag/query/stream`,
        token,
        payload,
        signal: controller.signal,
        onEvent: (event) => {
          const before = state.phase;
          state = reduceStreamEvent(state, event);
          // 検索が始まったら時間を数え、長くなったら「資料を探しています」に待ちの案内を足す
          if (before !== 'searching' && state.phase === 'searching' && !searchSlowTimer) {
            searchSlowTimer = setTimeout(() => {
              const next = markSearchSlow(state);
              if (next === state) return;
              state = next;
              render();
            }, STREAM_SEARCH_SLOW_AFTER_MS);
          }
          // 検索が終わったら数えるのをやめる（回答を作り始める前の待ちや、該当なしの保存の間に案内を足さない）
          if (searchSlowTimer && state.searchDone) {
            clearTimeout(searchSlowTimer);
            searchSlowTimer = null;
          }
          if (event.event === 'context' && isCurrent()) options.onModelFromQuestion(event.data?.modelFromQuestion);
          // 届いた分は、描画の 1 コマごとにまとめて出す
          if (!frame) {
            frame = requestAnimationFrame(() => {
              frame = 0;
              render();
            });
          }
        },
      });
      if (frame) cancelAnimationFrame(frame);
      if (abortRef.current === controller) abortRef.current = null;
      if (!isCurrent()) return 'handled';

      if (outcome.outcome === 'unconfirmed') {
        // 質問が届いたか分からない。送り直さず、会話が分かっていれば履歴から読み直す
        state = markUnconfirmed(state);
        reportTiming('unconfirmed'); // 読み直しを始める前に送る（読み直しの結果は含めない）
        setStreamActive(false);
        options.setLoading(false);
        if (currentSession) {
          render(true);
          const recovered = await recoverAnswer(currentSession, clientRequestId, localId, isCurrent, mode);
          if (!recovered) render(false);
        } else {
          // 新しい会話は ID が無いので読み直せない。届いていれば会話の一覧に出る（同期の 504 と同じく、一定の間確かめ直す）
          render(false);
          void refreshSessionList(mode).catch(() => undefined);
        }
        return 'handled';
      }
      if (outcome.outcome === 'http_error') {
        removePlaceholder();
        // 経路が無い・対象の外と応答で分かったとき。どちらも処理されていないので、同期でやり直してよい
        if (isStreamRouteMissing(outcome.status, outcome.body) || isStreamNotAllowed(outcome.status, outcome.body)) {
          reportTiming('fallback'); // この後の同期の送信は測らない
          return 'fallback';
        }
        // SECURITY: 認証切れは同期と同じ扱い（ログイン画面へ）。送り直さない。
        // 計測も送らない（切れたトークンで送ると 401 になり、API の 4xx が増えるだけで記録にならない）
        if (options.handleAuthenticationError(Object.assign(new Error('stream'), { status: outcome.status }))) {
          return 'handled';
        }
        reportTiming('error');
        // 同期の送信と同じ文にする（サーバー・Gateway の英語の文は出さない）
        options.setError(chatStreamHttpErrorMessage(outcome.status, outcome.body, (payload as { query?: string }).query));
        // 4xx は受け付けられていないので、呼び出し側は質問を入力欄に戻してよい。5xx（504 など）は
        // サーバーが処理を続けていることがあるので戻さない（送り直すと回答と履歴が二重になる）
        // 4xx は受け付けられていない（会話は保存されない）ので、新しい会話の印を消す
        if (outcome.status >= 400 && outcome.status < 500) newConversation().settle();
        return outcome.status >= 400 && outcome.status < 500 ? 'rejected' : 'handled';
      }
      if (outcome.outcome === 'error') {
        reportTiming('error');
        removePlaceholder();
        options.setError(chatStreamErrorEventMessage(state.error));
        return 'handled';
      }
      if (outcome.outcome === 'done') {
        const data = state.result || {};
        const patch = streamMessagePatch(state, elapsed(), false, mode);
        setMessages((previous) => previous.map((m) => {
          if (m.clientKey === localId) {
            return { ...m, ...patch, id: data.aiMessageId || localId, timestamp: data.timestamp || m.timestamp };
          }
          if (m.id === userMessageId && data.userMessageId) {
            return { ...m, id: data.userMessageId, clientKey: m.clientKey || userMessageId };
          }
          return m;
        }));
        // 全文を画面に出した（描画の処理を呼んだ時刻で近似）。途中の描画を待たずに届いた時点も、ここで出たとみなす
        timing?.markRendered(state);
        timing?.mark('done'); // 安全網。done を反映した描画（render）が先にあれば、その時点のまま動かない
        reportTiming('done', data.responseType);
        // 止めた・途切れた時は伝えない（次の質問では、待ちの案内を出す側に倒す）
        options.onAnswered?.(patch.responseType);
        if (!currentSession && data.sessionId) {
          newConversation().settle(); // 保存まで済んだ会話。下で一覧を読み込み直すので、確かめ直しは要らない
          options.setCurrentSession(data.sessionId);
          await options.fetchSessions(mode);
        }
        return 'handled';
      }
      // 止めた・途切れた: 届いた分を残す。受付まで届いていれば、その会話を今の会話にする
      const sessionId: string | null = state.sessionId || currentSession;
      if (!currentSession) {
        if (state.sessionId) options.setCurrentSession(state.sessionId);
        // 新しい会話が保存されるのは、回答ができた後（受付が画面に届く前に止めた・途切れた時も、質問が届いていれば
        // 保存される）。保存されるまで一覧を確かめ直す（すぐの 1 回を含む）。
        // 印が無い時（送信が issueRequestId を通っていない）は、今までどおり、受付まで届いた時に 1 回だけ読み込み直す
        if (!watchLeftConversations() && state.sessionId) void options.fetchSessions(mode);
      }
      if (outcome.outcome === 'aborted') {
        state = markStopped(state);
        render();
        reportTiming('stopped');
        return 'handled';
      }
      state = markInterrupted(state);
      render(true);
      reportTiming('interrupted'); // 読み直しを始める前に送る（読み直しの結果は含めない）
      setStreamActive(false);
      options.setLoading(false);
      const recovered = sessionId ? await recoverAnswer(sessionId, clientRequestId, localId, isCurrent, mode) : false;
      if (!recovered) render(false);
      return 'handled';
    } finally {
      if (searchSlowTimer) clearTimeout(searchSlowTimer);
      if (isCurrent()) {
        runRef.current = null;
        setStreamActive(false);
      }
    }
  };

  /**
   * 同期の API（POST /rag/query）が 29 秒の上限で切れた（504）ときの扱い。504 でなければ何もせず false を返す。
   *
   * サーバーは処理を続けて回答を保存するので、エラーとして見せず、同じ質問も送り直さない。
   * 続きの会話なら、この送信の clientRequestId を持つ回答を履歴から探して出す。新しい会話は ID が画面に無いので、
   * 会話の一覧を一定の間確かめ直し、一覧で確かめるよう案内する。
   * clientRequestId は issueRequestId() で作ったもの。送信の後に別の会話へ移っていたら、移動先に案内を足さず、
   * 読み直さない（元の会話へ引き戻さない）。回答は元の会話に保存され、開き直せば読める（#255 レビュー ①）。
   */
  const recoverTimedOut = (status: unknown, clientRequestId: string): boolean => {
    if (!isGatewayTimeout(status)) return false;
    const { setMessages, currentSession, ragMode } = options;
    if (!view.isSameView(clientRequestId)) {
      void options.fetchSessions(ragMode);
      return true;
    }
    const localId = `timeout-${crypto.randomUUID()}`;
    const state = markTimedOut(initialStreamState(), currentSession);
    runRef.current = localId;
    const isCurrent = () => runRef.current === localId;
    const render = (recovering: boolean) => {
      if (!isCurrent()) return;
      const patch = streamMessagePatch(state, 0, recovering);
      setMessages((previous) => previous.map((m) => (m.clientKey === localId ? { ...m, ...patch } : m)));
    };
    setMessages((previous) => [...previous, {
      id: localId, clientKey: localId, role: 'assistant', timestamp: new Date().toISOString(),
      ...streamMessagePatch(state, 0, Boolean(currentSession)),
    }]);
    void (async () => {
      try {
        if (currentSession) {
          const recovered = await recoverAnswer(currentSession, clientRequestId, localId, isCurrent, ragMode);
          if (!recovered) render(false);
        } else {
          await refreshSessionList(ragMode);
        }
      } catch {
        render(false);
      } finally {
        if (isCurrent()) runRef.current = null;
      }
    })();
    return true;
  };

  return {
    streamActive, recovering, runStream, stopStream, detachStream, recoverTimedOut, issueRequestId,
    /** チャットの画面を開いた時に呼ぶ。前の画面で、新しい会話の質問を送ったまま離れていたら、一覧を確かめ直す */
    resumeNewConversationWatch: () => { watchLeftConversations(); },
  };
}
