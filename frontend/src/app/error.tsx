'use client';

import { useEffect } from 'react';
import { PageLoadError } from '@/components/ui/PageLoadError';
import { UNEXPECTED_ERROR_MESSAGE, UNEXPECTED_ERROR_TITLE } from '@/lib/page-fallback-text.mjs';

/**
 * 画面の表示中に想定外の失敗が起きた時の画面（Next.js の既定の英語の画面の代わり）。
 * 例外の文は画面に出さない。
 */
export default function ErrorBoundary({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    // 例外の名前だけを残す（本文に利用者の入力やトークンが混ざる恐れがあるため出さない）
    console.error('Unexpected page error:', error.name, error.digest);
  }, [error]);

  // 同じ状態のまま描き直しても同じ失敗になりやすいため、ページごと読み込み直す
  return <PageLoadError title={UNEXPECTED_ERROR_TITLE} message={UNEXPECTED_ERROR_MESSAGE} />;
}
