'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { readUserInfo } from '@/lib/auth-helpers';

/** error: ログインの状態を確かめられなかった（通信の失敗など）。ログイン画面へは送らず、その場で案内する */
export type AdminGateState = 'loading' | 'ok' | 'denied' | 'error';

/**
 * Client-side admin gate. API routes must still enforce 403 server-side.
 * Shared by AdminOnlyGuard and /admin layout so checks don't drift.
 */
export function useAdminGate(): AdminGateState {
  const router = useRouter();
  const [state, setState] = useState<AdminGateState>('loading');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await readUserInfo();
      if (cancelled) return;
      // 通信の失敗でログイン画面へ送ると、ログイン画面がサインアウトさせる。ログインが無い・切れた時だけ送る
      if (result.status === 'failed') {
        setState('error');
        return;
      }
      if (result.status === 'signedOut') {
        router.replace('/login');
        return;
      }
      setState(result.info.isAdmin ? 'ok' : 'denied');
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  return state;
}
