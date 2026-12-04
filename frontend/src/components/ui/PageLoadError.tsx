'use client';

import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import { ErrorMessage } from '@/components/ui/ErrorMessage';

interface PageLoadErrorProps {
  /** 何が起きたかと、次に何をすればよいか（利用者に出す日本語の文） */
  message: string;
  /** 見出し（無ければ出さない） */
  title?: string;
  /** 「再読み込み」を出す（既定: 出す） */
  reload?: boolean;
  /** 再読み込みの代わりに呼ぶ処理（error.tsx の reset など） */
  onRetry?: () => void;
  /** 戻り先のリンク（既定: ホーム） */
  backHref?: string;
  backLabel?: string;
}

/**
 * 画面を開けなかった時の、画面いっぱいの案内（文・再読み込み・戻り先）。
 * 抜け出せなくならないよう、必ず戻り先のリンクを出す。
 */
export function PageLoadError({
  message,
  title,
  reload = true,
  onRetry,
  backHref = '/',
  backLabel = 'ホームに戻る',
}: PageLoadErrorProps) {
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-lg shadow-xl p-8 w-full max-w-[28rem] text-center">
        {title && <h1 className="text-xl font-bold text-gray-900 mb-4">{title}</h1>}
        <ErrorMessage message={message} variant="error" className="mb-6 text-left" />
        {reload && (
          <Button type="button" variant="primary" size="md" onClick={onRetry ?? (() => window.location.reload())} className="w-full">
            再読み込み
          </Button>
        )}
        <p className="text-gray-600 text-sm mt-4">
          <Link href={backHref} className="text-blue-600 hover:text-blue-700 font-semibold">
            {backLabel}
          </Link>
        </p>
      </div>
    </div>
  );
}
