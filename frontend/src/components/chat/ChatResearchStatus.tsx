import { Tag } from '@/components/ui/Tag';
import type { ResearchJobStatus } from '@/lib/research-polling.mjs';
import type { AnswerMode, ResearchQuota } from '@/types/chat';
import { RESEARCH_STATUS_MESSAGES } from '@/lib/chat-page-messages.mjs';

interface ChatResearchStatusProps {
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  /** NEXT_PUBLIC_RESEARCH_MODE の値（off / beta / on） */
  researchModeSetting: string;
  researchJob: ResearchJobStatus | null;
  researchRateLimited: boolean;
  researchIsRunning: boolean;
  researchModeAvailable: boolean;
  answerMode: AnswerMode;
  researchQuota: ResearchQuota | null;
  /** 失敗したときの「通常モードで質問する」 */
  onFallbackToNormal: () => void;
}

/**
 * 会話の下に出す、じっくり調査の進み具合と、じっくり調べるを選んだときの説明。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 * オンのときは紫をやめ、文字の印（Tag）で「じっくり調査」と示す。オフは切り出す前のまま。
 */
export function ChatResearchStatus({
  answerFirst,
  researchModeSetting,
  researchJob,
  researchRateLimited,
  researchIsRunning,
  researchModeAvailable,
  answerMode,
  researchQuota,
  onFallbackToNormal,
}: ChatResearchStatusProps) {
  const researchLabel = researchModeSetting === 'beta' ? 'じっくり調査（開発中）' : 'じっくり調査';
  const statusTextClass = answerFirst ? 'mt-1 text-sm text-ds-text' : 'mt-1 text-sm text-gray-700';
  return (
    <>
                {researchJob && ['queued', 'running', 'failed', 'unavailable'].includes(researchJob.status) && (
                  <div className="flex justify-start">
                    <section
                      aria-live="polite"
                      className={
                        answerFirst
                          ? `w-full max-w-3xl rounded-xl border px-4 py-3 ${researchJob.status === 'failed' || researchJob.status === 'unavailable' ? 'border-ds-caution-line bg-ds-caution-box' : 'border-ds-line bg-white'}`
                          : `w-full max-w-3xl rounded-lg border px-4 py-3 ${
                        researchJob.status === 'failed' || researchJob.status === 'unavailable'
                          ? 'border-amber-300 bg-amber-50'
                          : 'border-violet-200 bg-violet-50'
                      }`}
                    >
                      {answerFirst ? (
                        <h2 className="text-sm font-bold text-ds-text">
                          <span className="inline-flex flex-wrap items-center gap-2">
                            <Tag tone="info">じっくり調査</Tag>
                            {researchModeSetting === 'beta' && <Tag tone="caution">開発中</Tag>}
                          </span>
                        </h2>
                      ) : (
                        <h2 className="text-sm font-semibold text-violet-950">
                          {researchLabel}
                        </h2>
                      )}
                      {researchJob.status === 'queued' ? (
                        <p className={statusTextClass}>
                          受付済みです。混み合っているときは、順番が来るまで最大2分お待ちください。
                        </p>
                      ) : researchJob.status === 'running' ? (
                        <p className={statusTextClass}>
                          {researchJob.stage === 'planning' ? '観点を整理中' :
                            researchJob.stage === 'searching'
                              ? `検索中 ${researchJob.progress?.searchesDone || 0}/${researchJob.progress?.searchesTotal || 0}` :
                              researchJob.stage === 'selecting' ? '根拠を選定中' :
                                researchJob.stage === 'synthesizing' ? 'まとめ中' :
                                  researchJob.stage === 'checking' ? '照合中' : '結果を保存中'}
                        </p>
                      ) : researchJob.status === 'failed' && researchJob.error?.code === 'DispatchTimeout' ? (
                        <p className={statusTextClass}>
                          {RESEARCH_STATUS_MESSAGES.dispatchTimeout}
                        </p>
                      ) : researchJob.status === 'unavailable' ? (
                        <p className={statusTextClass}>
                          {RESEARCH_STATUS_MESSAGES.unavailable}
                        </p>
                      ) : (
                        <p className={statusTextClass}>
                          {RESEARCH_STATUS_MESSAGES.failed}
                        </p>
                      )}
                      {researchRateLimited && researchIsRunning && (
                        <p className={answerFirst ? 'mt-1 text-xs text-ds-caution' : 'mt-1 text-xs text-amber-800'}>アクセスが多いため、しばらくお待ちください</p>
                      )}
                      {(researchJob.status === 'failed' || researchJob.status === 'unavailable') && (
                        <button
                          type="button"
                          onClick={onFallbackToNormal}
                          className={answerFirst ? 'mt-2 inline-flex min-h-9 items-center text-sm font-medium text-ds-primary-strong underline underline-offset-2' : 'mt-2 text-sm font-medium text-violet-800 underline underline-offset-2'}
                        >
                          通常モードで質問する
                        </button>
                      )}
                    </section>
                  </div>
                )}
                {researchModeAvailable && answerMode === 'research' && !researchIsRunning && (
                  <div className={answerFirst ? 'mx-auto w-full max-w-3xl rounded-xl border border-ds-line bg-ds-primary-soft px-4 py-3 text-xs leading-relaxed text-ds-text' : 'mx-auto w-full max-w-3xl rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-xs leading-relaxed text-violet-950'}>
                    {researchModeSetting === 'beta'
                      ? '開発中の機能です。回答の正確さを検証しています。重要な判断は根拠資料で確認してください'
                      : '複数の観点で検索し、資料間の違いを照合します。回答まで1〜3分かかります。'}
                    {researchQuota && (
                      <span className="ml-1">本日残り {researchQuota.remaining} 回</span>
                    )}
                  </div>
                )}
    </>
  );
}
