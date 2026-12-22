import Link from 'next/link';
import { Tag } from '@/components/ui/Tag';

interface ChatHeaderProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  isLawMode: boolean;
  /** スマートフォン幅の「メニューを開く」 */
  onToggleSidebar: () => void;
  /** 「こうなってほしい」（要望の送信画面を開く） */
  onOpenWish: () => void;
}

/**
 * チャット画面の上部の帯（ロゴ、「こうなってほしい」、「ホームへ戻る」）。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 * オンのときは画面の共通デザイン基準（ds- の色）で組む。オフは切り出す前のまま。
 */
export function ChatHeader({ answerFirst, isLawMode, onToggleSidebar, onOpenWish }: ChatHeaderProps) {
  return (
      <div
        className={
          answerFirst
            ? 'bg-white border-b border-ds-line px-4 sm:px-6 py-2 flex justify-between items-center flex-shrink-0'
            : 'bg-white border-b border-gray-200 px-4 sm:px-6 py-2 flex justify-between items-center flex-shrink-0 shadow-sm backdrop-blur-sm bg-white/95'
        }
      >
        <div className="flex items-center gap-2.5">
          {/* Mobile Menu Button */}
          <button
            onClick={onToggleSidebar}
            className={
              answerFirst
                ? 'md:hidden inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-ds-text hover:bg-ds-ground focus:outline-none focus:ring-2 focus:ring-ds-primary transition-colors'
                : 'md:hidden p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors'
            }
            aria-label="メニューを開く"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <div className="flex items-center gap-1.5">
            <div
              className={
                answerFirst
                  ? 'w-7 h-7 bg-ds-primary rounded-lg flex items-center justify-center'
                  : 'w-7 h-7 bg-gradient-to-br from-blue-500 to-blue-600 rounded-lg flex items-center justify-center'
              }
            >
              <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
              </svg>
            </div>
            <div>
              <h1 className={answerFirst ? 'text-lg sm:text-xl font-bold text-ds-text leading-tight' : 'text-lg sm:text-xl font-bold text-gray-900 leading-tight'}>EleKnowledge</h1>
              <span className={answerFirst ? 'hidden sm:inline-block text-xs text-ds-sub mt-0 leading-tight' : 'hidden sm:inline-block text-[0.625rem] text-gray-500 mt-0 leading-tight'}>
                {isLawMode ? '法令チャット' : 'RAGチャット'}
              </span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isLawMode && answerFirst && <Tag tone="caution">プレリリース</Tag>}
          {isLawMode && !answerFirst && (
            <span className="inline-flex items-center rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-900">
              プレリリース
            </span>
          )}
          <button
            type="button"
            onClick={() => onOpenWish()}
            aria-label="こうなってほしい"
            className={
              answerFirst
                ? 'inline-flex min-h-10 items-center gap-1 whitespace-nowrap px-2.5 py-1.5 border border-ds-line rounded-lg text-xs sm:text-sm font-medium text-ds-text bg-white hover:bg-ds-ground transition-colors'
                : 'inline-flex items-center gap-1 px-2.5 py-1.5 border border-violet-200 rounded-lg text-xs sm:text-sm font-medium text-violet-800 bg-violet-50 hover:bg-violet-100 transition-colors'
            }
          >
            {/* 狭い幅では折り返さないよう短い呼び名にする（オンのとき） */}
            {answerFirst ? (
              <>
                <span className="hidden sm:inline">こうなってほしい</span>
                <span className="sm:hidden">要望</span>
              </>
            ) : 'こうなってほしい'}
          </button>
          <Link
            href="/"
            className={
              answerFirst
                ? 'inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap px-2.5 sm:px-3 py-1.5 border border-ds-line rounded-lg text-xs sm:text-sm font-medium text-ds-text bg-white hover:bg-ds-ground transition-colors'
                : 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 border border-gray-300 rounded-lg text-xs sm:text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors'
            }
          >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
          </svg>
          <span className="hidden sm:inline">ホームへ戻る</span>
          <span className="sm:hidden">ホーム</span>
        </Link>
        </div>
      </div>
  );
}
