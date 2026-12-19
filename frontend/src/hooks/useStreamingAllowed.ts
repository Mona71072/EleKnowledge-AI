'use client';

import { useEffect, useState } from 'react';
import { getUserInfo } from '@/lib/auth-helpers';
import { canStreamMode, streamingAudience } from '@/lib/rag-stream.mjs';
import type { ChatMode } from '@/types/chat';

// 値は 'on'（全員）・'admin'（管理者だけ）・それ以外（オフ）。サーバー側の RagStreamingAudience と合わせる
const RAG_STREAMING_AUDIENCE = streamingAudience(process.env.NEXT_PUBLIC_RAG_STREAMING);
// 法令モードだけの対象（設計 10.4 L2）。未設定はオフ。サーバー側の RagStreamingLawAudience と合わせる
const RAG_STREAMING_LAW_AUDIENCE = streamingAudience(process.env.NEXT_PUBLIC_RAG_STREAMING_LAW);
const AUDIENCES = { normal: RAG_STREAMING_AUDIENCE, law: RAG_STREAMING_LAW_AUDIENCE };

/**
 * この利用者の画面で、回答を届いた順に出すかを、チャットのモードごとに答える関数を返す
 * （docs/design-2026-11-20-rag-streaming.md。法令モードは 10 章）。
 *
 * 対象が管理者だけのときは、ID トークンのグループを 1 回だけ確かめる。分かるまでは false（同期の回答のまま）。
 * SECURITY: ここは無駄な呼び出しを避けるための判定。守るのはサーバー側で、対象の外には 403 を返す。
 */
export function useStreamingAllowed(): (mode: ChatMode) => boolean {
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (AUDIENCES.normal !== 'admin' && AUDIENCES.law !== 'admin') return undefined;
    let active = true;
    getUserInfo().then((info) => {
      if (active) setIsAdmin(Boolean(info?.isAdmin));
    }).catch(() => {
      if (active) setIsAdmin(false);
    });
    return () => { active = false; };
  }, []);
  return (mode: ChatMode) => canStreamMode(mode, AUDIENCES, isAdmin);
}
