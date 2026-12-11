'use client';

import { useEffect, useRef, useState } from 'react';
import { getIdToken } from '@/lib/auth-helpers';
import { getSenpaiConversations, readSenpaiConversation, type SenpaiConversationSummary } from '@/lib/knowledge-senpai-history.mjs';
import type { SenpaiChatController, SenpaiChatSnapshot } from '@/lib/knowledge-senpai-chat.mjs';
import {
  SENPAI_PENDING_KEY, SENPAI_SAVE_WINDOW_MS, SENPAI_WATCH_INTERVAL_MS,
  browserSessionStorage, createNewConversationTracker, type NewConversationTracker,
} from '@/lib/new-conversation-watch.mjs';

type ControllerRef = { current: SenpaiChatController | null };
export type SenpaiHistoryEntry = SenpaiConversationSummary & { pending?: boolean };

type TrackerRef = { current: NewConversationTracker | null };

/** 「実行中の相談」の印（lib/new-conversation-watch.mjs）。相談ごとに持ち、画面を開き直しても続くよう、タブに置く */
function senpaiTracker(ref: TrackerRef): NewConversationTracker {
  if (!ref.current) {
    ref.current = createNewConversationTracker({
      storage: browserSessionStorage(), key: SENPAI_PENDING_KEY, windowMs: SENPAI_SAVE_WINDOW_MS,
    });
  }
  return ref.current;
}

function safeMessage(error: unknown, fallback: string) {
  const known = error as { code?: string; message?: string } | null;
  return known?.code && known.message ? known.message : fallback;
}

/** Server-owned histories; only the active consultation remains in browser memory. */
export function useSenpaiHistory(snapshot: SenpaiChatSnapshot, controllerRef: ControllerRef) {
  const [sessions, setSessions] = useState<SenpaiConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [complete, setComplete] = useState(true);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const [revision, setRevision] = useState(0);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const detailRequest = useRef<AbortController | null>(null);
  const wasRunning = useRef(false);
  const openRef = useRef<(id: string) => Promise<void>>(async () => {});
  // 実行中の相談を手放しても（別の相談を開く・新しい相談を始める・ほかの画面へ行って戻る）、サーバーは走り切って保存する。
  // 保存は手放した後なので、その相談が一覧に出るまで、一定の間、一覧を確かめ直す（lib/new-conversation-watch.mjs）
  const runningId = useRef<string | null>(null);
  const quietReload = useRef(false);
  const trackerRef = useRef<NewConversationTracker | null>(null);

  function resetSelection() {
    sequence.current += 1;
    detailRequest.current?.abort();
    detailRequest.current = null;
    setOpening(false);
    setOpenError('');
    window.history.replaceState(null, '', '/knowledge/chat');
  }

  async function openConversation(conversationId: string) {
    const current = ++sequence.current;
    detailRequest.current?.abort();
    const request = new AbortController();
    detailRequest.current = request;
    // 実行中の相談は、履歴を読み込めるまで続ける（restore が置き換えるときに止める）。失敗したときは元の相談が残る。
    setOpening(true);
    setOpenError('');
    try {
      const saved = await readSenpaiConversation({
        baseUrl: process.env.NEXT_PUBLIC_CHAT_API_URL || '', getToken: getIdToken,
        conversationId, signal: request.signal,
      });
      if (!mounted.current || current !== sequence.current || request.signal.aborted) return;
      if (!controllerRef.current) throw new Error('Controller unavailable');
      controllerRef.current.restore(saved);
      window.history.replaceState(null, '', `/knowledge/chat?conversation=${encodeURIComponent(conversationId)}`);
    } catch (cause) {
      if (mounted.current && current === sequence.current && !request.signal.aborted) {
        setOpenError(safeMessage(cause, '相談履歴を開けませんでした。もう一度選択してください。'));
      }
    } finally {
      if (mounted.current && current === sequence.current) setOpening(false);
    }
  }
  useEffect(() => { openRef.current = openConversation; });

  useEffect(() => {
    mounted.current = true;
    senpaiTracker(trackerRef).leave(); // 前にこの画面を離れた時に実行中だった相談を、確かめ直す対象にする
    const conversationId = new URLSearchParams(window.location.search).get('conversation');
    if (conversationId) void openRef.current(conversationId);
    return () => {
      mounted.current = false;
      sequence.current += 1;
      detailRequest.current?.abort();
    };
  }, []);

  useEffect(() => {
    const request = new AbortController();
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // 確かめ直しの回は、「読み込み中」もエラーも出さない（利用者が頼んだ読み込みではない）
    const quiet = quietReload.current;
    quietReload.current = false;
    if (!quiet) {
      setLoading(true);
      setError('');
    }
    /**
     * 手放した相談のうち、一覧に出たものを待つのをやめる。まだ一覧に無い相談が残っていれば、少し後にもう一度確かめる
     * （期限を過ぎた相談は、印の側で消える）。listed が null は、一覧を読めなかった回
     */
    const checkWaiting = (listed: SenpaiConversationSummary[] | null) => {
      const tracker = senpaiTracker(trackerRef);
      for (const { scope } of listed ? tracker.waiting() : []) {
        if (listed?.some((session) => session.conversationId === scope)) tracker.found(scope);
      }
      if (tracker.waiting().length === 0) return;
      retry = setTimeout(() => {
        if (tracker.waiting().length === 0) return; // 待つ間に期限を過ぎたら、もう読まない
        quietReload.current = true;
        setRevision((value) => value + 1);
      }, SENPAI_WATCH_INTERVAL_MS);
    };
    getSenpaiConversations({
      baseUrl: process.env.NEXT_PUBLIC_CHAT_API_URL || '', getToken: getIdToken, signal: request.signal,
    }).then((result) => {
      if (!current) return;
      setSessions(result.sessions);
      setComplete(result.complete);
      setError(''); // 確かめ直しの回で読めた時は、前の回の失敗の表示を消す
      checkWaiting(result.sessions);
    }).catch((cause) => {
      if (!current) return;
      // 確かめ直しの回の失敗は出さない。どちらの回でも、待っている相談があれば次の回で確かめる
      if (!quiet) setError(safeMessage(cause, '相談履歴を取得できませんでした。再試行してください。'));
      checkWaiting(null);
    }).finally(() => {
      if (current && !quiet) setLoading(false);
    });
    return () => {
      current = false;
      request.abort();
      if (retry) clearTimeout(retry);
    };
  }, [revision]);

  useEffect(() => {
    const tracker = senpaiTracker(trackerRef);
    if (snapshot.running && snapshot.conversationId) {
      if (runningId.current && runningId.current !== snapshot.conversationId) {
        // 実行中のまま、別の相談の実行に替わった。前の相談は手放したものとして、一覧に出るまで確かめ直す
        tracker.leave(runningId.current);
        quietReload.current = true;
        setRevision((value) => value + 1);
      }
      runningId.current = snapshot.conversationId;
      tracker.note(snapshot.conversationId);
    }
    if (wasRunning.current && !snapshot.running) {
      // 実行中の相談を手放した時（別の相談を開いた・新しい相談を始めた）は、その相談が一覧に出るまで確かめ直す。
      // 同じ相談のまま終わった時（回答が届いた・取り消した）は、画面にその相談が出ているので、今までどおり 1 回だけ読む
      if (runningId.current && snapshot.conversationId !== runningId.current) tracker.leave(runningId.current);
      else if (runningId.current) tracker.settle(runningId.current);
      runningId.current = null;
      setRevision((value) => value + 1);
    }
    wasRunning.current = snapshot.running;
    if (snapshot.conversationId && snapshot.running) {
      window.history.replaceState(null, '', `/knowledge/chat?conversation=${encodeURIComponent(snapshot.conversationId)}`);
    }
  }, [snapshot.running, snapshot.conversationId]);

  const active = snapshot.conversationId;
  const stored = sessions.find((session) => session.conversationId === active);
  const entries: SenpaiHistoryEntry[] = [...sessions];
  if (active && snapshot.turns.length > 0 && (snapshot.running || !stored)) {
    const now = new Date().toISOString();
    const current: SenpaiHistoryEntry = {
      conversationId: active, title: snapshot.turns[0].query.slice(0, 50),
      createdAt: stored?.createdAt || now, lastMessageTime: now,
      messageCount: snapshot.turns.length, daysUntilDeletion: stored?.daysUntilDeletion ?? 60,
      pending: true,
    };
    entries.splice(0, entries.length, current, ...entries.filter((entry) => entry.conversationId !== active));
  }

  return {
    entries, loading, error, complete, opening, openError,
    openConversation, resetSelection, refresh: () => setRevision((value) => value + 1),
  };
}
