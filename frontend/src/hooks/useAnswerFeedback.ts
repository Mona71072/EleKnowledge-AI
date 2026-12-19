'use client';

import { useState, type Dispatch, type SetStateAction } from 'react';
import axios from 'axios';
import {
  BadFeedbackReasonId,
  FEEDBACK_COMMENT_MAX,
} from '@/lib/chat-failures';
import type { Message } from '@/types/chat';

/** 評価の結果を画面に知らせるトースト（チャット画面の ToastState と同じ形）。 */
export interface AnswerFeedbackToast {
  message: string;
  variant: 'success' | 'error' | 'info';
}

/** useAnswerFeedback に渡すもの。状態の持ち主はチャット画面（page.tsx）のまま。 */
export interface UseAnswerFeedbackOptions {
  /** いま開いている会話の ID（無ければ評価を送らない） */
  currentSession: string | null;
  /** 画面のメッセージ（送信に失敗した時に、評価の前の行へ戻すために使う） */
  messages: Message[];
  setMessages: Dispatch<SetStateAction<Message[]>>;
  /** ID トークンを取る（チャット画面の getAuthToken） */
  getAuthToken: () => Promise<string>;
  /** チャット履歴 API の URL（NEXT_PUBLIC_CHAT_API_URL） */
  chatApiUrl: string;
  /** 結果の案内を出す */
  setToast: (toast: AnswerFeedbackToast | null) => void;
}

/**
 * 回答の評価（👍👎・👎の理由と補足）の状態と、送信の処理。
 * チャット画面（page.tsx）から移した。表示は ChatMessageBubble、いつ呼ぶかは画面が決める。
 * 評価の送信の 401 は、ログイン画面へ移る対象の外（docs/api/common.md）。失敗はトーストで案内する。
 *
 * @param options 会話の ID・メッセージ・認証・API の URL・トーストの出し方
 */
export function useAnswerFeedback({
  currentSession, messages, setMessages, getAuthToken, chatApiUrl, setToast,
}: UseAnswerFeedbackOptions) {
  // 👎 直後に理由ワンタップを出す対象（必須にしない＝スキップ可）
  const [pendingBadMessageId, setPendingBadMessageId] = useState<string | null>(null);
  const [pendingBadComment, setPendingBadComment] = useState('');
  const [feedbackBusyIds, setFeedbackBusyIds] = useState<Record<string, true>>({});

  /**
   * 評価を送る。画面は先に書き換え、失敗したら評価の前の行へ戻す。
   *
   * @param messageId 評価する回答の ID
   * @param feedback 👍 は good、👎 は bad
   * @param reason 👎 の理由（選んだ時だけ）
   * @param comment 👎 の補足（書いた時だけ）
   */
  const handleFeedback = async (
    messageId: string,
    feedback: 'good' | 'bad',
    reason?: BadFeedbackReasonId,
    comment?: string,
  ) => {
    if (!currentSession || feedbackBusyIds[messageId]) return;

    const previous = messages.find((m) => m.id === messageId);
    const trimmedComment = comment?.trim().slice(0, FEEDBACK_COMMENT_MAX);

    setFeedbackBusyIds((prev) => ({ ...prev, [messageId]: true }));
    setMessages((prev) => prev.map((m) =>
      m.id === messageId
        ? {
            ...m,
            feedback,
            feedbackReason: feedback === 'bad' ? (reason || m.feedbackReason || null) : null,
            feedbackComment:
              feedback === 'good'
                ? null
                : trimmedComment
                  ? trimmedComment
                  : m.feedbackComment,
          }
        : m
    ));

    if (feedback === 'good') {
      setPendingBadMessageId(null);
      setPendingBadComment('');
    } else if (!reason && !trimmedComment) {
      setPendingBadMessageId(messageId);
      setPendingBadComment('');
    } else if (trimmedComment) {
      setPendingBadMessageId(null);
      setPendingBadComment('');
    }

    try {
      const token = await getAuthToken();
      const body: Record<string, string> = {
        sessionId: currentSession,
        feedback,
      };
      if (feedback === 'bad' && reason) {
        body.reason = reason;
      }
      if (feedback === 'bad' && trimmedComment) {
        body.comment = trimmedComment;
      }
      await axios.put(`${chatApiUrl}/chat/messages/${messageId}/feedback`, body, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });

      // 👎 初回タップはパネル誘導だけでトーストしない（うるささ防止）
      if (feedback === 'good') {
        setToast({ message: 'ありがとうございます。評価を記録しました。', variant: 'success' });
      } else if (trimmedComment) {
        setToast({ message: '補足を記録しました。', variant: 'success' });
      } else if (reason) {
        setToast({ message: '理由を記録しました。補足があれば続けて書けます。', variant: 'info' });
      }
    } catch (err) {
      // SECURITY: エラー全体をログに出さない。err.config に headers.Authorization（ID トークン）と、送った本文（補足の文）が入る。
      // message・statusText も自由な文字列なので出さず、数値の HTTP ステータスと、決まった形の識別子（ERR_NETWORK など）だけにする
      const failure = err as { code?: unknown; response?: { status?: unknown } } | null;
      const status = failure?.response?.status;
      const code = failure?.code;
      console.error('Error submitting feedback:', {
        status: typeof status === 'number' && Number.isInteger(status) ? status : undefined,
        code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : undefined,
      });
      if (previous) {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? previous : m)));
      }
      if (feedback === 'bad' && !reason && !trimmedComment) {
        setPendingBadMessageId((pendingId) => (pendingId === messageId ? null : pendingId));
      }
      setToast({ message: '評価の送信に失敗しました。もう一度お試しください。', variant: 'error' });
    } finally {
      setFeedbackBusyIds((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    }
  };

  /** 👎 の理由を選んだ時。書きかけの補足も一緒に送る。 */
  const handleBadReason = async (messageId: string, reason: BadFeedbackReasonId) => {
    await handleFeedback(messageId, 'bad', reason, pendingBadComment);
  };

  /** 理由を選ばずに補足だけを送る（補足が空なら何もしない）。 */
  const handleBadCommentOnly = async (messageId: string) => {
    if (!pendingBadComment.trim()) return;
    await handleFeedback(messageId, 'bad', undefined, pendingBadComment);
  };

  /** 👎 の理由の欄を開く。前に送った補足があれば入れておく。 */
  const openBadReasonPanel = (messageId: string, existingComment?: string | null) => {
    setPendingBadMessageId(messageId);
    setPendingBadComment(existingComment || '');
  };

  return {
    pendingBadMessageId, setPendingBadMessageId, pendingBadComment, setPendingBadComment, feedbackBusyIds,
    handleFeedback, handleBadReason, handleBadCommentOnly, openBadReasonPanel,
  };
}
