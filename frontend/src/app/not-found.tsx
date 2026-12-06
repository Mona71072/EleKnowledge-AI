import { PageLoadError } from '@/components/ui/PageLoadError';
import { NOT_FOUND_MESSAGE, NOT_FOUND_TITLE } from '@/lib/page-fallback-text.mjs';

/** 存在しない URL を開いた時の画面（Next.js の既定の英語の 404 の代わり） */
export default function NotFound() {
  return <PageLoadError title={NOT_FOUND_TITLE} message={NOT_FOUND_MESSAGE} reload={false} />;
}
