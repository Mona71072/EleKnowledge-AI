import type { Session } from '@/types/chat';
import { CHAT_PAGE_MESSAGES } from '@/lib/chat-page-messages.mjs';

interface ChatSidebarProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  /** スマートフォン幅で左の列を開いているか */
  open: boolean;
  onClose: () => void;
  isLoadingSessions: boolean;
  /** 会話の一覧を読み込めなかった（「まだ会話はありません」と取り違えないようにする） */
  loadFailed?: boolean;
  sessions: Session[];
  currentSession: string | null;
  onNewSession: () => void;
  onOpenSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

/**
 * チャット画面の左の列（新規チャット、セッション一覧、削除）と、スマートフォン幅で開いたときの背景の覆い。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 * オンのときは白の地・線の枠（ds- の色）で組む。オフは切り出す前のまま。
 */
export function ChatSidebar({
  answerFirst,
  open,
  onClose,
  isLoadingSessions,
  loadFailed = false,
  sessions,
  currentSession,
  onNewSession,
  onOpenSession,
  onDeleteSession,
}: ChatSidebarProps) {
  return (
    <>
        {/* Mobile Sidebar Overlay */}
        {open && (
          <div
            className="fixed inset-0 bg-black bg-opacity-50 z-40 md:hidden"
            onClick={onClose}
          />
        )}

        {/* Sidebar - Session List */}
        <div className={`fixed md:static inset-y-0 left-0 z-50 md:z-auto w-64 bg-white border-r ${answerFirst ? 'border-ds-line' : 'border-gray-200'} flex flex-col h-full max-h-full transform transition-transform duration-300 ease-in-out ${
          open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}>
          {/* Mobile Sidebar Header */}
          <div className={answerFirst ? 'md:hidden flex items-center justify-between p-4 border-b border-ds-line flex-shrink-0' : 'md:hidden flex items-center justify-between p-4 border-b border-gray-200 flex-shrink-0'}>
            <h2 className={answerFirst ? 'text-lg font-semibold text-ds-text' : 'text-lg font-semibold text-gray-900'}>メニュー</h2>
            <button
              onClick={onClose}
              className={answerFirst ? 'inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-ds-text hover:bg-ds-ground focus:outline-none' : 'p-2 rounded-md text-gray-600 hover:bg-gray-100 focus:outline-none'}
              aria-label="メニューを閉じる"
            >
              <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* New Session Button */}
          <div className={answerFirst ? 'flex-shrink-0 p-4 border-b border-ds-line bg-white' : 'flex-shrink-0 p-4 border-b border-gray-200 bg-gradient-to-b from-white to-gray-50'}>
            <button
              onClick={() => {
                onNewSession();
                onClose();
              }}
              className={
                answerFirst
                  ? 'w-full min-h-11 px-4 py-2.5 bg-ds-primary text-white rounded-lg hover:bg-ds-primary-strong transition-colors font-bold text-sm flex items-center justify-center gap-2 focus:outline-none focus:ring-2 focus:ring-ds-primary focus:ring-offset-2'
                  : 'w-full px-4 py-2.5 bg-gradient-to-r from-blue-600 to-blue-700 text-white rounded-lg hover:from-blue-700 hover:to-blue-800 transition-all font-medium text-sm shadow-md hover:shadow-lg transform hover:scale-[1.02] active:scale-[0.98] flex items-center justify-center gap-2'
              }
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              新規チャット
            </button>
          </div>

          {/* Session List */}
          <div className="flex-1 overflow-y-auto min-h-0 max-h-full scroll-smooth">
            {isLoadingSessions ? (
              <div className={answerFirst ? 'p-4 text-center text-ds-sub' : 'p-4 text-center text-gray-500'}>
                読み込み中...
              </div>
            ) : sessions.length === 0 ? (
              <div className={answerFirst ? 'p-4 text-center text-ds-sub text-sm' : 'p-4 text-center text-gray-500 text-sm'}>
                {loadFailed ? CHAT_PAGE_MESSAGES.sessionsUnavailable : CHAT_PAGE_MESSAGES.sessionsEmpty}
              </div>
            ) : (
              <div className="space-y-0.5 p-1">
                {sessions.map((session, index) => (
                  <div
                    key={session.sessionId}
                    onClick={() => {
                      onOpenSession(session.sessionId);
                      onClose();
                    }}
                    className={`p-2 rounded-lg cursor-pointer transition-all duration-200 group ${
                      answerFirst
                        ? `${currentSession === session.sessionId ? 'bg-ds-primary-soft border-l-4 border-ds-primary' : 'hover:bg-ds-ground'}`
                        : currentSession === session.sessionId
                          ? 'bg-gradient-to-r from-blue-50 to-blue-100/50 border-l-4 border-blue-600 shadow-sm'
                          : 'hover:bg-gray-50 hover:shadow-sm'
                    }`}
                    style={{ animationDelay: `${index * 50}ms` }}
                  >
                    <div className="flex justify-between items-start">
                      <div className="flex-1 truncate min-w-0">
                        <p className={answerFirst ? 'font-medium text-[0.8125rem] text-ds-text truncate leading-tight' : 'font-medium text-[0.8125rem] text-gray-900 truncate leading-tight'}>
                          {session.title}
                        </p>
                        <p className={answerFirst ? 'text-xs text-ds-sub mt-0 flex items-center gap-1.5' : 'text-[0.6875rem] text-gray-500 mt-0 flex items-center gap-1.5'}>
                          <span>{session.messageCount}件</span>
                          <span className={answerFirst ? 'text-ds-sub' : 'text-gray-400'}>・</span>
                          <span className={answerFirst ? 'text-ds-sub' : 'text-gray-500'}>残り {session.daysUntilDeletion} 日</span>
                        </p>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteSession(session.sessionId);
                        }}
                        className={
                          answerFirst
                            ? 'opacity-0 group-hover:opacity-100 focus:opacity-100 ml-1.5 -my-1.5 inline-flex min-h-9 min-w-9 items-center justify-center text-ds-sub hover:text-ds-problem flex-shrink-0 transition-all duration-200 hover:bg-ds-problem-soft rounded-lg'
                            : 'opacity-0 group-hover:opacity-100 ml-1.5 text-gray-400 hover:text-red-600 flex-shrink-0 transition-all duration-200 hover:bg-red-50 rounded p-0.5'
                        }
                        title="削除"
                        aria-label="会話を削除"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>
    </>
  );
}
