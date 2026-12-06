'use client';

import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import axios from 'axios';
import type { ChatMode, Message } from '@/types/chat';
import {
  STREAM_SEARCH_SLOW_AFTER_MS, initialStreamState, isStreamNotAllowed, isStreamRouteMissing, markInterrupted,
  markSearchSlow, markStopped, markUnconfirmed, readRagStream, reduceStreamEvent, streamMessagePatch,
} from '@/lib/rag-stream.mjs';
import { chatStreamErrorEventMessage, chatStreamHttpErrorMessage } from '@/lib/chat-send-error.mjs';

// 途切れた回答を履歴から読み直す間隔と回数（2 秒おきに最大 60 秒）
const RECOVERY_INTERVAL_MS = 2000;
const RECOVERY_ATTEMPTS = 30;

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
  fetchSessionMessages: (sessionId: string, mode?: ChatMode) => Promise<void>;
  /** 質問から読み取った機種が届いたとき（未選択なら「機種」に入れる処理は画面側が持つ） */
  onModelFromQuestion: (model: unknown) => void;
  /** 回答が最後まで届いたとき、回答の種類を伝える（待ちの案内が「前に検索した回答が返った時刻」を覚えるのに使う） */
  onAnswered?: (responseType: string | undefined) => void;
}

/**
 * 通常モードの回答を、届いた順に出す（POST /rag/query/stream）。設計: docs/design-2026-11-20-rag-streaming.md。
 *
 * - 回答は会話の一覧（messages）の 1 件として持ち、届くたびに中身を重ねる。資料の一覧が先に入り、本文がその上に伸びる
 * - 「止める」は表示を止めるだけ。途切れたときは届いた分を残し、履歴から読み直す
 * - 同じ質問は送り直さない（サーバーは走り切って保存するので、送り直すと 2 回保存される）
 */
export function useRagStream(options: RagStreamOptions) {
  const [streamActive, setStreamActive] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef<string | null>(null);

  /** 表示中のストリームを手放す（別の会話へ移る・新しい会話を始める）。サーバーは走り切って回答を保存する */
  const detachStream = () => {
    runRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamActive(false);
  };

  /** 「止める」。表示を止めるだけで、回答は履歴に残る */
  const stopStream = () => {
    abortRef.current?.abort();
  };

  /** 保存済みの回答が増えたら、会話を読み込み直す */
  const recoverAnswer = async (
    sessionId: string, knownAssistantCount: number, isCurrent: () => boolean,
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, RECOVERY_INTERVAL_MS));
      if (!isCurrent()) return true;
      try {
        const token = await options.getAuthToken();
        const response = await axios.get(`${options.chatApiUrl}/chat/sessions/${sessionId}/messages`, {
          params: { mode: 'normal' },
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        });
        const saved = (response.data.messages || []).filter((m: Message) => m.role === 'assistant').length;
        if (saved > knownAssistantCount) {
          if (!isCurrent()) return true;
          await options.fetchSessionMessages(sessionId, 'normal');
          void options.fetchSessions('normal');
          return true;
        }
      } catch (err) {
        if (options.handleAuthenticationError(err)) return true;
        // 一時的な失敗は次の回で読み直す
      }
    }
    return false;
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
    const localId = `stream-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const startedAt = performance.now();
    const knownAssistantCount = options.messages.filter((m) => m.role === 'assistant').length;
    let state = initialStreamState();
    let frame = 0;
    let searchSlowTimer: ReturnType<typeof setTimeout> | null = null;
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
          const recovered = await recoverAnswer(currentSession, knownAssistantCount, isCurrent);
          if (!recovered) render(false);
        } else {
          // 新しい会話は ID が無いので読み直せない。届いていれば会話の一覧に出る
          render(false);
          void options.fetchSessions(options.ragMode);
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
        // 同期の送信と同じ文にする（サーバー・Gateway の英語の文は出さない）
        options.setError(chatStreamHttpErrorMessage(outcome.status, outcome.body, (payload as { query?: string }).query));
        // 4xx は受け付けられていないので、呼び出し側は質問を入力欄に戻してよい。5xx（504 など）は
        // サーバーが処理を続けていることがあるので戻さない（送り直すと回答と履歴が二重になる）
        return outcome.status >= 400 && outcome.status < 500 ? 'rejected' : 'handled';
      }
      if (outcome.outcome === 'error') {
        removePlaceholder();
        options.setError(chatStreamErrorEventMessage(state.error));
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
        // 止めた・途切れた時は伝えない（次の質問では、待ちの案内を出す側に倒す）
        options.onAnswered?.(patch.responseType);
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
      const recovered = sessionId ? await recoverAnswer(sessionId, knownAssistantCount, isCurrent) : false;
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

  return { streamActive, runStream, stopStream, detachStream };
}
