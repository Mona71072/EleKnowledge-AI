import { useEffect, type ComponentProps, type RefObject } from 'react';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { ChatFilterBar } from '@/components/chat/ChatFilterBar';
import {
  RESEARCH_SOURCE_LABELS,
  type ResearchSource,
} from '@/lib/research-sources.mjs';
import { shouldSubmitChatOnKeyDown } from '@/lib/chat-submit-key.mjs';
import { CHAT_PAGE_MESSAGES } from '@/lib/chat-page-messages.mjs';
import type { AnswerMode, ResearchQuota } from '@/types/chat';

interface ChatComposerProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  isLawMode: boolean;
  /** NEXT_PUBLIC_RESEARCH_MODE の値（off / beta / on） */
  researchModeSetting: string;
  researchModeAvailable: boolean;
  answerMode: AnswerMode;
  onAnswerModeChange: (mode: AnswerMode) => void;
  researchQuota: ResearchQuota | null;
  /** 選べる検索対象と、いま選んでいる検索対象（選べるものに合わせて整えた値） */
  researchSourceOptions: ResearchSource[];
  selectedResearchSources: ResearchSource[];
  onToggleResearchSource: (source: ResearchSource) => void;
  /** 絞り込み（通常モードのときだけ出す）。ChatFilterBar にそのまま渡す */
  filterBar: Omit<ComponentProps<typeof ChatFilterBar>, 'answerFirst'>;
  readOnlySession: boolean;
  loading: boolean;
  researchIsRunning: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  input: string;
  onInputChange: (value: string) => void;
  onSend: () => void;
  /** 回答が順に届いている間 true。送信ボタンを「止める」に替え、入力欄は書けるままにする */
  canStop?: boolean;
  /** 「止める」を押したとき（表示を止める。回答は履歴に残る） */
  onStop?: () => void;
}

/** 入力欄の高さを、内容に合わせる。上限は 12.5rem（max-h と同じ。px で決め打ちしない） */
function fitTextareaHeight(target: HTMLTextAreaElement) {
  target.style.height = 'auto';
  const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  target.style.height = `${Math.min(target.scrollHeight, 12.5 * rootPx)}px`;
}

/**
 * チャット画面の下部（回答モード、絞り込み、法令・読み取り専用の案内、入力欄、送信）。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 */
export function ChatComposer({
  answerFirst,
  isLawMode,
  researchModeSetting,
  researchModeAvailable,
  answerMode,
  onAnswerModeChange,
  researchQuota,
  researchSourceOptions,
  selectedResearchSources,
  onToggleResearchSource,
  filterBar,
  readOnlySession,
  loading,
  researchIsRunning,
  textareaRef,
  input,
  onInputChange,
  onSend,
  canStop = false,
  onStop,
}: ChatComposerProps) {
  // 窓の幅が変わると、文字の基準（大きなモニターでは幅に合わせて大きくなる）も変わる。
  // 入力の時に px で決めた高さが残ると、見える行が減るので、決め直す
  useEffect(() => {
    const onResize = () => {
      if (textareaRef.current) fitTextareaHeight(textareaRef.current);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [textareaRef]);
  return (
          <div className={answerFirst ? 'border-t border-ds-line bg-white sticky bottom-0 z-10 flex-shrink-0' : 'border-t border-gray-200 bg-white/95 backdrop-blur-sm sticky bottom-0 z-10 flex-shrink-0 shadow-lg'}>
            <div className="p-3 sm:p-4">
              {researchModeAvailable && (
                <div className="mb-2.5 flex flex-wrap items-center gap-2">
                  <SegmentedControl<AnswerMode>
                    aria-label="回答モード"
                    value={answerMode}
                    disabled={loading || researchIsRunning || readOnlySession}
                    onChange={onAnswerModeChange}
                    options={[
                      { value: 'normal', label: '通常' },
                      {
                        value: 'research',
                        label: (
                          <span className="inline-flex items-center gap-1.5">
                            じっくり調べる
                            {researchModeSetting === 'beta' && (
                              <span className={answerFirst ? 'rounded border border-ds-line px-1 text-xs text-ds-sub' : 'rounded border border-violet-200 px-1 text-[0.625rem] text-violet-800'}>開発中</span>
                            )}
                            {researchQuota && <span className={answerFirst ? 'text-xs' : 'text-[0.625rem]'}>残り {researchQuota.remaining} 回</span>}
                          </span>
                        ),
                      },
                    ]}
                  />
                  {answerMode === 'research' && researchSourceOptions.length > 1 && (
                    <fieldset className={answerFirst ? 'flex flex-wrap items-center gap-3 text-xs text-ds-text' : 'flex flex-wrap items-center gap-3 text-xs text-violet-950'}>
                      <legend className="sr-only">検索対象</legend>
                      <span className="font-medium">検索対象:</span>
                      {researchSourceOptions.map((source) => (
                        <label key={source} className="inline-flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={selectedResearchSources.includes(source)}
                            onChange={() => onToggleResearchSource(source)}
                          />
                          {RESEARCH_SOURCE_LABELS[source]}
                          {source === 'knowhow' && <span className={answerFirst ? 'text-xs text-ds-sub' : 'text-[0.625rem] text-violet-700'}>（参考・正規文書ではない）</span>}
                        </label>
                      ))}
                    </fieldset>
                  )}
                </div>
              )}
              {/* Filter bar: collapsible, active filters summarized when closed */}
              {!isLawMode && (
                <ChatFilterBar answerFirst={answerFirst} {...filterBar} />
              )}
              {isLawMode && (
                <div className={answerFirst ? 'mb-2 rounded-lg border border-ds-line bg-ds-law-soft px-3 py-2 text-xs leading-relaxed text-ds-law' : 'mb-2 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-950'}>
                  収録中の現行法令を対象にしたプレリリース版です。条例・告示・通知、過去時点の適用は別途確認してください。
                </div>
              )}
              {readOnlySession && (
                <div className={answerFirst ? 'mb-2 rounded-lg border border-ds-caution-line bg-ds-caution-box px-3 py-2 text-xs text-ds-caution' : 'mb-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900'}>
                  {CHAT_PAGE_MESSAGES.readOnlyNotice}
                </div>
              )}
              <div className="flex gap-2 sm:gap-3 items-end">
                <div className="flex-1 relative">
                  <textarea
                    ref={textareaRef}
                    value={input}
                    onChange={(e) => {
                      onInputChange(e.target.value);
                      // 高さを自動調整
                      fitTextareaHeight(e.target as HTMLTextAreaElement);
                    }}
                    onKeyDown={(e) => {
                      if (shouldSubmitChatOnKeyDown(e)) {
                        e.preventDefault();
                        onSend();
                      }
                    }}
                    placeholder={readOnlySession
                      ? CHAT_PAGE_MESSAGES.readOnlyPlaceholder
                      : isLawMode
                        ? '調べたい法令・条文・工事条件を入力してください'
                        : '質問を入力してください... (Shift+Enterで改行、Enterで送信)'}
                    disabled={(loading && !canStop) || researchIsRunning || readOnlySession}
                    rows={1}
                    className={
                      answerFirst
                        ? 'w-full px-3 py-2 pr-10 border border-ds-line rounded-lg focus:outline-none focus:ring-2 focus:ring-ds-primary focus:border-ds-primary disabled:opacity-50 text-sm transition-all placeholder:text-ds-sub placeholder:opacity-100 placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis hover:border-ds-sub bg-white text-ds-text resize-none min-h-[2.625rem] max-h-[12.5rem] overflow-y-auto'
                        : 'w-full px-3 py-2 pr-10 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 disabled:opacity-50 text-sm transition-all placeholder:text-gray-500 placeholder:opacity-100 shadow-sm hover:border-gray-400 bg-white text-gray-900 resize-none min-h-[2.625rem] max-h-[12.5rem] overflow-y-auto'
                    }
                    style={{
                      height: 'auto',
                      minHeight: '2.625rem',
                    }}
                  />
                  {input.trim() && (
                    <button
                      onClick={() => onInputChange('')}
                      className={answerFirst ? 'absolute right-2.5 top-2 text-ds-sub hover:text-ds-text transition-colors' : 'absolute right-2.5 top-2 text-gray-400 hover:text-gray-600 transition-colors'}
                      aria-label="入力をクリア"
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  )}
                </div>
                {loading && canStop && onStop ? (
                  // 止める（取り消しのボタンの色・四角のアイコン。文言はカーソルを合わせると出る）
                  <button
                    type="button"
                    onClick={onStop}
                    aria-label="回答を止める"
                    title="止める"
                    className="min-h-11 w-11 flex-shrink-0 flex items-center justify-center rounded-lg border border-ds-problem bg-white text-ds-problem transition-colors hover:bg-ds-problem-soft focus:outline-none focus:ring-2 focus:ring-ds-problem focus:ring-offset-2"
                  >
                    <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden>
                      <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
                    </svg>
                  </button>
                ) : (
                <button
                  onClick={onSend}
                  disabled={loading || researchIsRunning || readOnlySession || !input.trim()}
                  className={
                    answerFirst
                      ? 'min-h-11 px-3 sm:px-4 py-2.5 bg-ds-primary text-white rounded-lg hover:bg-ds-primary-strong disabled:bg-ds-line disabled:text-ds-sub disabled:cursor-not-allowed transition-colors font-bold text-sm flex items-center gap-2 flex-shrink-0 focus:outline-none focus:ring-2 focus:ring-ds-primary focus:ring-offset-2'
                      : 'px-3 sm:px-4 py-2.5 bg-gradient-to-r from-blue-600 to-blue-700 text-white rounded-lg hover:from-blue-700 hover:to-blue-800 disabled:opacity-50 disabled:cursor-not-allowed transition-all shadow-md hover:shadow-lg font-medium text-sm flex items-center gap-2 flex-shrink-0 transform hover:scale-105 active:scale-95 disabled:transform-none'
                  }
                >
                  {loading ? (
                    <>
                      <svg className="animate-spin h-5 w-5" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                      </svg>
                      <span className="hidden sm:inline">送信中</span>
                    </>
                  ) : (
                    <>
                      <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                      </svg>
                      <span className="hidden sm:inline">送信</span>
                    </>
                  )}
                </button>
                )}
              </div>
            </div>
          </div>
  );
}
