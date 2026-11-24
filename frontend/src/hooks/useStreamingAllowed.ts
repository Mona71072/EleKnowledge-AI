'use client';

import { useEffect, useState } from 'react';
import { getUserInfo } from '@/lib/auth-helpers';
import { canUseStreaming, streamingAudience } from '@/lib/rag-stream.mjs';

// 値は 'on'（全員）・'admin'（管理者だけ）・それ以外（オフ）。サーバー側の RagStreamingAudience と合わせる
const RAG_STREAMING_AUDIENCE = streamingAudience(process.env.NEXT_PUBLIC_RAG_STREAMING);

/**
 * この利用者の画面で、通常モードの回答を届いた順に出すか（docs/design-2026-11-20-rag-streaming.md）。
 *
 * 対象が管理者だけのときは、ID トークンのグループを 1 回だけ確かめる。分かるまでは false（同期の回答のまま）。
 * SECURITY: ここは無駄な呼び出しを避けるための判定。守るのはサーバー側で、対象の外には 403 を返す。
 */
export function useStreamingAllowed(): boolean {
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (RAG_STREAMING_AUDIENCE !== 'admin') return undefined;
    let active = true;
    getUserInfo().then((info) => {
      if (active) setIsAdmin(Boolean(info?.isAdmin));
    }).catch(() => {
      if (active) setIsAdmin(false);
    });
    return () => { active = false; };
  }, []);
  return canUseStreaming(RAG_STREAMING_AUDIENCE, isAdmin);
}
