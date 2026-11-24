import { emptyStateText } from '@/lib/answer-evidence.mjs';

// 空状態のクリック可能な質問サジェスト（ホーム画面のチップと同一）
const SUGGESTED_QUESTIONS = [
  'KE-LG の据付で注意すべきポイントは？',
  '異音が出るときに最初に確認する項目は？',
  'エラーコードの原因と対処を手順で教えて',
];

const LAW_SUGGESTED_QUESTIONS = [
  '昇降機の設置に関係する現行法令を教えて',
  '建築基準法で昇降機の定期検査について定めている条文は？',
  '工事で確認が必要な消防法令の根拠を教えて',
];

interface ChatEmptyStateProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  isLawMode: boolean;
  /** 質問例を押したとき（入力欄に入れる） */
  onSuggestedQuestion: (question: string) => void;
}

/**
 * 質問がまだないときのチャット画面（見出し、説明、質問例、注記）。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 */
export function ChatEmptyState({ answerFirst, isLawMode, onSuggestedQuestion }: ChatEmptyStateProps) {
  return (
              <div className="flex items-center justify-center h-full w-full min-w-0">
                <div className="text-center w-full max-w-lg px-4 mx-auto">
                  <div className="mb-5">
                    <div
                      className={
                        answerFirst
                          ? 'w-16 h-16 mx-auto bg-ds-primary-soft rounded-xl flex items-center justify-center'
                          : 'w-16 h-16 mx-auto bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-lg'
                      }
                    >
                      <svg className={answerFirst ? 'w-8 h-8 text-ds-primary' : 'w-8 h-8 text-white'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                      </svg>
                    </div>
                  </div>
                  <h2 className={answerFirst ? 'text-xl sm:text-2xl font-bold text-ds-text mb-2 leading-tight' : 'text-xl sm:text-2xl font-bold text-gray-900 mb-2 leading-tight'}>
                    {emptyStateText(answerFirst, isLawMode).heading}
                  </h2>
                  <p className={answerFirst ? 'text-ds-sub text-sm sm:text-base mb-6 leading-relaxed' : 'text-gray-500 text-sm sm:text-base mb-6 leading-relaxed'}>
                    {emptyStateText(answerFirst, isLawMode).description}
                  </p>
                  <div className="space-y-2 text-left">
                    {(isLawMode ? LAW_SUGGESTED_QUESTIONS : SUGGESTED_QUESTIONS).map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => onSuggestedQuestion(q)}
                        className={
                          answerFirst
                            ? 'w-full flex items-center gap-3 px-4 py-3 rounded-xl border border-ds-line bg-white text-sm text-ds-text hover:border-ds-primary hover:bg-ds-primary-soft hover:text-ds-primary-strong transition-colors focus:outline-none focus:ring-2 focus:ring-ds-primary'
                            : 'w-full flex items-center gap-3 px-4 py-3 rounded-xl border border-gray-200 bg-white text-sm text-gray-700 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-700 transition-colors shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
                        }
                      >
                        <svg className={answerFirst ? 'w-4 h-4 text-ds-primary flex-shrink-0' : 'w-4 h-4 text-blue-500 flex-shrink-0'} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
                        </svg>
                        <span className="flex-1">{q}</span>
                        <svg className={answerFirst ? 'w-4 h-4 text-ds-sub flex-shrink-0' : 'w-4 h-4 text-gray-300 flex-shrink-0'} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                        </svg>
                      </button>
                    ))}
                  </div>
                  {isLawMode ? (
                    <p className={answerFirst ? 'mt-5 text-xs leading-relaxed text-ds-sub' : 'mt-5 text-xs leading-relaxed text-gray-500'}>
                      条例・告示・通知や過去時点の適用は、この検索対象に含まれません。
                    </p>
                  ) : (
                    <p className={answerFirst ? 'mt-5 text-xs text-ds-sub leading-relaxed' : 'mt-5 text-xs text-gray-400 leading-relaxed'}>
                      下の「絞り込み」から資料タイプ・機種を指定すると精度が上がります。
                      <br />
                      回答の下で「解けた / 解けない」を押すと改善に活かせます（理由・補足は任意）。
                    </p>
                  )}
                </div>
              </div>
  );
}
