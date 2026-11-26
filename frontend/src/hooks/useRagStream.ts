'use client';

import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import axios from 'axios';
import type { ChatMode, Message } from '@/types/chat';
import {
  createViewTracker, initialStreamState, isGatewayTimeout, isStreamNotAllowed, isStreamRouteMissing, markInterrupted, markStopped,
  markTimedOut, markUnconfirmed,
  readRagStream, recoverSavedAnswer, reduceStreamEvent, refreshSessionsWhileWaiting, streamMessagePatch,
  type SessionLoadResult,
} from '@/lib/rag-stream.mjs';

export type { SessionLoadResult };

// 途切れた回答を履歴から読み直す間隔と回数（2 秒おきに最大 60 秒）
const RECOVERY_INTERVAL_MS = 2000;
const RECOVERY_ATTEMPTS = 30;
// 新しい会話の回答が届かなかったとき、会話の一覧を確かめ直す間隔と回数（5 秒おきに最大 60 秒）
const SESSION_LIST_REFRESH_INTERVAL_MS = 5000;
const SESSION_LIST_REFRESH_ATTEMPTS = 12;
// hook が自分で出す GET（履歴・会話一覧の ID）の上限。応答もエラーも返らないとき、読み直しが止まらないようにする
const REQUEST_TIMEOUT_MS = 10000;
// 1 回の確認（GET・画面に出すための読み込み直し）を失敗とみなすまでの時間。axios の上限より少し長くする
const STEP_TIMEOUT_MS = 12000;
// 読み直し全体の期限。確認が毎回時間切れになっても、ここで「読み直せなかった」に替えて送信欄を戻す
const RECOVERY_TOTAL_LIMIT_MS = 90000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  fetchSessions: (mode?: ChatMode) => Promise<void>;
  /**
   * 会話を読み込み直す。画面へ反映できたら 'ok'、反映しなかったら 'failed'（失敗・後の呼び出しに追い越された）、
   * 認証切れは 'auth'（画面がログインへ進める）。fromRecovery が true なら、一時的な失敗でもエラーを出さない
   */
  fetchSessionMessages: (sessionId: string, mode?: ChatMode, fromRecovery?: boolean) => Promise<SessionLoadResult>;
  /** 質問から読み取った機種が届いたとき（未選択なら「機種」に入れる処理は画面側が持つ） */
  onModelFromQuestion: (model: unknown) => void;
}

/**
 * 通常モードの回答を、届いた順に出す（POST /rag/query/stream）。設計: docs/design-2026-11-20-rag-streaming.md。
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

  /** 表示中のストリームと読み直しを手放す（別の会話へ移る・新しい会話を始める）。サーバーは走り切って回答を保存する */
  const detachStream = () => {
    // 読み直しが見つけた回答を出すために会話を読み込み直すとき（fetchSessionMessages が最初に呼ぶ）は、手放さない
    if (ownReloadRef.current) return;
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

  /** 送信ごとの要求の ID（clientRequestId）を作る。送信の時点の画面の世代と対で覚える（#255 レビュー ①） */
  const issueRequestId = () => view.issue();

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
        reload: async () => {
          let pending: Promise<SessionLoadResult>;
          ownReloadRef.current = true;
          try {
            // fetchSessionMessages は、最初の await より前に detachStream を呼ぶ。その呼び出しだけを読み直し自身のものとみなす。
            // 途中の一時的な失敗ではエラーを出さない（回数を使い切ったときの「読み直せなかった」の案内に任せる）
            pending = options.fetchSessionMessages(sessionId, mode, true);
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
    const generation = view.generation();
    await refreshSessionsWhileWaiting({
      attempts: SESSION_LIST_REFRESH_ATTEMPTS,
      wait: () => sleep(SESSION_LIST_REFRESH_INTERVAL_MS),
      isCurrent: () => view.generation() === generation,
      listSessionIds: async () => {
        const token = await options.getAuthToken();
        const response = await axios.get(`${options.chatApiUrl}/chat/sessions`, {
          params: { mode },
          timeout: REQUEST_TIMEOUT_MS,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        });
        const sessions: unknown[] = Array.isArray(response.data?.sessions) ? response.data.sessions : [];
        return sessions.map((session) => (session as { sessionId?: unknown } | null)?.sessionId);
      },
      refresh: () => options.fetchSessions(mode),
      isAuthError: options.handleAuthenticationError,
      stepDeadline: () => sleep(STEP_TIMEOUT_MS),
    });
  };

  /**
   * 質問を送り、届いた順に画面へ出す。
   * 'fallback' を返すのは、経路が無い・対象の外と応答で分かったときだけ（呼び出し側は同期でやり直してよい）。
   * 応答が返る前の通信の失敗では返さない。質問が届いていることがあり、送り直すと回答と履歴が二重になる。
   */
  const runStream = async (
    payload: object, token: string, userMessageId: string,
  ): Promise<'handled' | 'fallback'> => {
    const { setMessages, currentSession } = options;
    const localId = `stream-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const startedAt = performance.now();
    const clientRequestId = (payload as { clientRequestId?: unknown }).clientRequestId;
    let state = initialStreamState();
    let frame = 0;
    abortRef.current = controller;
    runRef.current = localId;
    setStreamActive(true);
    const isCurrent = () => runRef.current === localId;
    const elapsed = () => (performance.now() - startedAt) / 1000;
    const render = (recovering = false) => {
      if (!isCurrent()) return;
      const patch = streamMessagePatch(state, elapsed(), recovering);
      setMessages((previous) => previous.map((m) => (m.clientKey === localId ? { ...m, ...patch } : m)));
    };
    const removePlaceholder = () => setMessages((previous) => previous.filter((m) => m.clientKey !== localId));
    setMessages((previous) => [...previous, {
      id: localId, clientKey: localId, role: 'assistant', timestamp: new Date().toISOString(),
      ...streamMessagePatch(state, 0),
    }]);
    try {
      const outcome = await readRagStream({
        url: `${options.apiUrl}/rag/query/stream`,
        token,
        payload,
        signal: controller.signal,
        onEvent: (event) => {
          state = reduceStreamEvent(state, event);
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
        setStreamActive(false);
        options.setLoading(false);
        if (currentSession) {
          render(true);
          const recovered = await recoverAnswer(currentSession, clientRequestId, localId, isCurrent);
          if (!recovered) render(false);
        } else {
          // 新しい会話は ID が無いので読み直せない。届いていれば会話の一覧に出る（同期の 504 と同じく、一定の間確かめ直す）
          render(false);
          void refreshSessionList(options.ragMode).catch(() => undefined);
        }
        return 'handled';
      }
      if (outcome.outcome === 'http_error') {
        removePlaceholder();
        // 経路が無い・対象の外と応答で分かったとき。どちらも処理されていないので、同期でやり直してよい
        if (isStreamRouteMissing(outcome.status, outcome.body) || isStreamNotAllowed(outcome.status, outcome.body)) {
          return 'fallback';
        }
        // SECURITY: 認証切れは同期と同じ扱い（ログイン画面へ）。送り直さない
        if (options.handleAuthenticationError(Object.assign(new Error('stream'), { status: outcome.status }))) {
          return 'handled';
        }
        options.setError(`エラーが発生しました: ${outcome.body?.message || outcome.status}`);
        return 'handled';
      }
      if (outcome.outcome === 'error') {
        removePlaceholder();
        options.setError(`エラーが発生しました: ${state.error?.message || 'Unknown error'}`);
        return 'handled';
      }
      if (outcome.outcome === 'done') {
        const data = state.result || {};
        const patch = streamMessagePatch(state, elapsed());
        setMessages((previous) => previous.map((m) => {
          if (m.clientKey === localId) {
            return { ...m, ...patch, id: data.aiMessageId || localId, timestamp: data.timestamp || m.timestamp };
          }
          if (m.id === userMessageId && data.userMessageId) {
            return { ...m, id: data.userMessageId, clientKey: m.clientKey || userMessageId };
          }
          return m;
        }));
        if (!currentSession && data.sessionId) {
          options.setCurrentSession(data.sessionId);
          await options.fetchSessions(options.ragMode);
        }
        return 'handled';
      }
      // 止めた・途切れた: 届いた分を残す。受付まで届いていれば、その会話を今の会話にする
      const sessionId: string | null = state.sessionId || currentSession;
      if (!currentSession && state.sessionId) {
        options.setCurrentSession(state.sessionId);
        void options.fetchSessions(options.ragMode);
      }
      if (outcome.outcome === 'aborted') {
        state = markStopped(state);
        render();
        return 'handled';
      }
      state = markInterrupted(state);
      render(true);
      setStreamActive(false);
      options.setLoading(false);
      const recovered = sessionId ? await recoverAnswer(sessionId, clientRequestId, localId, isCurrent) : false;
      if (!recovered) render(false);
      return 'handled';
    } finally {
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

  return { streamActive, recovering, runStream, stopStream, detachStream, recoverTimedOut, issueRequestId };
}
