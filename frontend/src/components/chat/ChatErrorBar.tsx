interface ChatErrorBarProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  message: string;
  onDismiss: () => void;
}

/**
 * 入力欄の上に出すエラーの帯（閉じられる）。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 * オンのときは「問題」の色（ds-problem）で組む。オフは切り出す前のまま。
 */
export function ChatErrorBar({ answerFirst, message, onDismiss }: ChatErrorBarProps) {
  return (
            <div className={answerFirst ? 'border-t border-ds-problem bg-ds-problem-soft px-4 sm:px-6 py-3 flex-shrink-0' : 'border-t border-red-200 bg-red-50 px-4 sm:px-6 py-3 flex-shrink-0'}>
              <div className="flex items-start gap-2">
                <svg className={answerFirst ? 'w-5 h-5 text-ds-problem flex-shrink-0 mt-0.5' : 'w-5 h-5 text-red-600 flex-shrink-0 mt-0.5'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <p className={answerFirst ? 'text-sm text-ds-problem flex-1' : 'text-sm text-red-800 flex-1'}>{message}</p>
                <button
                  onClick={onDismiss}
                  className={answerFirst ? '-my-2 inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-ds-problem hover:bg-white flex-shrink-0' : 'text-red-600 hover:text-red-800 flex-shrink-0'}
                  aria-label="エラーを閉じる"
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
  );
}
