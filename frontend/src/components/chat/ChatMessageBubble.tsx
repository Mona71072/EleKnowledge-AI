import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChatMessageFeedback } from '@/components/chat/ChatMessageFeedback';
import { PageCandidateList } from '@/components/chat/PageCandidateList';
import { NotFoundPanel } from '@/components/chat/NotFoundPanel';
import { SourceDocumentList } from '@/components/chat/SourceDocumentList';
import { answerFirstMarkdownComponents, markdownComponents, normalizeTableMarkdown } from '@/components/chat/ChatMarkdown';
import { Tag } from '@/components/ui/Tag';
import {
  docsNotInEvidence,
  isStandardNotFoundText,
  orderDocsByCitation,
  isAnswerSettled,
  notFoundNotice,
  pageForDocument,
  pagesForDocument,
  searchedScopeText,
  showsCandidateList,
} from '@/lib/answer-evidence.mjs';
import { documentHref, documentHrefWithPage } from '@/lib/documents';
import { safeExternalHref } from '@/lib/safe-external-href.mjs';
import { lawCitationNames, linkCitedNames, numberCitedNames } from '@/lib/citation-links.mjs';
import { listedSourceDocuments } from '@/lib/research-sources.mjs';
import { formatResearchAnswer } from '@/lib/research-answer-format.mjs';
import { resolveAssistantDisplayText } from '@/lib/chat-display-text.mjs';
import type { BadFeedbackReasonId } from '@/lib/chat-failures';
import type { Message } from '@/types/chat';

type SourceDocument = NonNullable<Message['sourceDocuments']>[number];

/** 資料を見分ける値（重複の除外と、本文の番号と一覧の行の対応付けで同じものを使う） */
const docKey = (doc: SourceDocument) => (doc.lawCitation
  ? `${doc.lawCitation.lawId}:${doc.lawCitation.provisionReference || doc.lawCitation.provisionType}`
  : doc.sourceUri || doc.documentName || '');

const getUniqueDocs = (docs: Message['sourceDocuments'] = []) => {
    const seen = new Set<string>();
    return docs.filter((doc) => {
      const key = docKey(doc);
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

interface ChatMessageBubbleProps {
  message: Message;
  /** 会話の中の位置（並びのアニメーションの遅れと、直前の質問の取り出しに使う） */
  index: number;
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）のとき true */
  answerFirst: boolean;
  isLawMode: boolean;
  /** NEXT_PUBLIC_RESEARCH_MODE の値（off / beta / on） */
  researchModeSetting: string;
  currentSession: string | null;
  /** タイプライター表示中の回答の ID と、表示済みの文字 */
  streamingMessageId: string | null;
  streamingMessages: Record<string, string>;
  /** いまの絞り込み（見つからない時の案内に使う） */
  selectedCategories: string[];
  selectedModel: string;
  /** 見つからない時の次の一手を出すか（最新の回答で、読み取り専用でないとき） */
  showNotFoundActions: boolean;
  /** 参考資料の一覧を全部開いているか */
  citationsOpen: boolean;
  onToggleCitations: () => void;
  /** 聞き返しの項目を押したとき（入力欄に足す） */
  onClarifyQuestion: (question: string) => void;
  /** オフの見つからない時の「資料カテゴリの絞り込みを外す」 */
  onClearCategoryFilter: () => void;
  /** オンの見つからない時の「絞り込みを外して探す」 */
  onRetryWithoutFilters: () => void;
  /** オンの見つからない時の「この資料を入れてほしい」 */
  onRequestDocument: () => void;
  /** 見つからなかった回答を、ノウハウカードの調査候補にする（管理者だけ。出さないときは渡さない） */
  onOpenKbGap?: () => void;
  /** 評価（ChatMessageFeedback にそのまま渡す） */
  copied: boolean;
  feedbackPanelOpen: boolean;
  pendingComment: string;
  feedbackBusy: boolean;
  onCopy: () => void;
  onGood: () => void;
  onBad: () => void;
  onReason: (reason: BadFeedbackReasonId) => void;
  onCommentChange: (comment: string) => void;
  onCommentSubmit: () => void;
  onOpenPanel: () => void;
  onClosePanel: () => void;
}

/**
 * 会話の 1 件（利用者の吹き出し／回答のカード）。回答では候補・本文・見つからない時の案内・参考資料・評価を出す。
 * 表示だけを受け持ち、状態はチャット画面（app/chat/page.tsx）に置く。
 * オンのときは回答を白のカード（線の枠・角丸 12px）にし、ds- の色だけで組む。オフは切り出す前のまま。
 */
export function ChatMessageBubble({
  message,
  index,
  answerFirst,
  isLawMode,
  researchModeSetting,
  currentSession,
  streamingMessageId,
  streamingMessages,
  selectedCategories,
  selectedModel,
  showNotFoundActions,
  citationsOpen,
  onToggleCitations,
  onClarifyQuestion,
  onClearCategoryFilter,
  onRetryWithoutFilters,
  onRequestDocument,
  onOpenKbGap,
  copied,
  feedbackPanelOpen,
  pendingComment,
  feedbackBusy,
  onCopy,
  onGood,
  onBad,
  onReason,
  onCommentChange,
  onCommentSubmit,
  onOpenPanel,
  onClosePanel,
}: ChatMessageBubbleProps) {
  // 本文の資料名を当てる相手（この回答が返した資料だけ）。資料名 → その資料・該当ページを開く URL
  const targetDocs = message.role === 'assistant' ? getUniqueDocs(message.sourceDocuments) : [];
  const citationTargets = targetDocs.map((doc) => {
    const ctx = { sessionId: currentSession, messageId: message.id };
    if (doc.lawCitation) return { names: lawCitationNames(doc.documentName, doc.lawCitation.lawTitle || doc.title, doc.lawCitation.provisionReference), href: safeExternalHref(doc.lawCitation.sourceUrl), provision: doc.lawCitation.provisionReference };
    // 本文にページが書かれていなくても、分かるときは該当ページを開く（回答を先に出す表示のとき）
    const page = answerFirst ? pageForDocument(doc, message.pageCandidates) : undefined;
    return {
      names: [doc.documentName, doc.title],
      href: typeof page === 'number' ? documentHrefWithPage(doc.sourceUri, page, ctx) : documentHref(doc.sourceUri, ctx),
      pageHref: (pageNumber: number) => documentHrefWithPage(doc.sourceUri, pageNumber, ctx),
    };
  });
  // 画面に出す本文。じっくり調べるの本文は、オンのとき見出しを整え、参考資料と同じ内容の一覧と、主張の下の抜粋を省く
  // （資料は回答の下の参考資料に番号・ページつきで出る）。オフと、ほかの種類の回答は表を整えるだけ。
  const omitSourceList = listedSourceDocuments(message.sourceDocuments).length > 0;
  const displayMarkdown = (text: string) => (answerFirst && message.responseType === 'research'
    ? formatResearchAnswer(normalizeTableMarkdown(text), { omitSourceList, omitQuotes: true })
    : normalizeTableMarkdown(text));
  // 本文の番号は全文で数える（表示途中の文字で数えると、参考資料の番号と合わなくなる）
  const citedByNumber = answerFirst && targetDocs.length > 0
    ? numberCitedNames(displayMarkdown(message.content || ''), citationTargets).cited.map((entry) => ({
      key: docKey(targetDocs[entry.targetIndex]),
      number: entry.number,
      pages: entry.pages,
    }))
    : [];
  // ストリーミングの回答（設計 docs/design-2026-11-20-rag-streaming.md 4 章）。
  // 進み具合の 1 行は出そろうまで「情報」の色、出そろったら補足の文字にする。操作（コピー・評価）は出そろってから。
  const stream = message.role === 'assistant' ? message.stream : undefined;
  const streamRunning = Boolean(stream) && !['done', 'error', 'interrupted', 'stopped', 'unconfirmed', 'timed_out'].includes(stream!.phase);
  const streamUnfinished = Boolean(stream) && stream!.phase !== 'done';
  return (
                  <div
                    className={`flex min-w-0 animate-fade-in ${
                      message.role === 'user' ? 'justify-end' : 'justify-start'
                    }`}
                    style={{ animationDelay: `${index * 40}ms` }}
                  >
                    <div
                      className={`break-words min-w-0 ${
                        message.role === 'user'
                          ? answerFirst
                            ? 'px-4 py-2.5 rounded-[0.875rem] rounded-br-[0.125rem] bg-ds-primary text-white max-w-[85%] sm:max-w-[70%]'
                            : 'px-4 py-2.5 rounded-2xl rounded-br-md bg-gradient-to-br from-blue-600 to-blue-700 text-white shadow-sm max-w-[85%] sm:max-w-[70%]'
                          // オンの回答のカード（じっくり調査も同じ白のカード。種類は下の文字の印で示す）
                          : answerFirst
                            ? 'px-4 py-3 rounded-xl bg-white border border-ds-line text-ds-text max-w-full sm:max-w-[92%]'
                            : message.responseType === 'research'
                            ? 'px-4 py-3 rounded-2xl rounded-tl-md bg-violet-50 border border-violet-200 text-gray-900 shadow-sm max-w-full sm:max-w-[92%]'
                            : 'px-4 py-3 rounded-2xl rounded-tl-md bg-white border border-gray-200 text-gray-900 shadow-sm max-w-full sm:max-w-[92%]'
                      }`}
                    >
                      {/* Role Indicator (assistant only) */}
                      {message.role === 'assistant' && (
                        <div className="flex items-center gap-1.5 mb-2">
                          <div className={answerFirst ? 'w-6 h-6 rounded-full bg-ds-primary-soft flex items-center justify-center' : 'w-6 h-6 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center'} aria-hidden>
                            <svg className={answerFirst ? 'w-3.5 h-3.5 text-ds-primary' : 'w-3.5 h-3.5 text-white'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                            </svg>
                          </div>
                          <span className={answerFirst ? 'text-xs font-semibold text-ds-sub' : 'text-xs font-semibold text-gray-500'}>EleKnowledge AI</span>
                        </div>
                      )}

                      {stream && stream.label && (
                        <p
                          role="status"
                          aria-live="polite"
                          className={streamRunning
                            ? 'mb-2 flex items-center gap-2 text-[0.8125rem] text-ds-primary-strong'
                            : 'mb-2 text-xs text-ds-sub'}
                        >
                          {streamRunning && (
                            <span className="inline-block h-2 w-2 flex-none rounded-full bg-ds-primary animate-pulse motion-reduce:animate-none" aria-hidden />
                          )}
                          {stream.label}
                        </p>
                      )}

                      {answerFirst && message.responseType === 'research' && (
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          {/* 「開発中」は隣の印で示すので、ここには重ねて書かない */}
                          <Tag tone="info">じっくり調査</Tag>
                          {researchModeSetting === 'beta' && <Tag tone="caution">開発中</Tag>}
                        </div>
                      )}

                      {!answerFirst && message.responseType === 'research' && (
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold text-violet-900">
                            {researchModeSetting === 'beta' ? 'じっくり調査（開発中）' : 'じっくり調査'}
                          </span>
                          {researchModeSetting === 'beta' && (
                            <span className="rounded border border-violet-200 bg-white px-1.5 py-0.5 text-[0.625rem] font-medium text-violet-800">
                              開発中
                            </span>
                          )}
                        </div>
                      )}

                      <div className="w-full">
                        {message.role === 'assistant' ? (
                          <div className="space-y-3">
                            {/* WHY: 成功定義は該当頁到達。候補を本文より上に出す（design-2026-07-29）。
                                NEXT_PUBLIC_ANSWER_FIRST=on のときは回答を先にし、候補は本文の下に「根拠」として出す（design-2026-11-17 §2.3） */}
                            {!answerFirst && message.pageCandidates && message.pageCandidates.length > 0 && (
                              <PageCandidateList
                                candidates={message.pageCandidates}
                                responseType={message.responseType}
                                answerFirst={answerFirst}
                                hrefFor={(c) => documentHrefWithPage(c.sourceUri, c.pageNumber, { sessionId: currentSession, messageId: message.id })}
                              />
                            )}

                            {message.responseType === 'clarify' && message.clarifyQuestions && message.clarifyQuestions.length > 0 && (
                              <div className={answerFirst ? 'rounded-xl border border-ds-line bg-ds-primary-soft p-3' : 'rounded-lg border border-amber-200 bg-amber-50 p-3'}>
                                <p className={answerFirst ? 'text-xs font-bold text-ds-primary-strong mb-1.5' : 'text-xs font-semibold text-amber-900 mb-1.5'}>追加で教えてください</p>
                                <div className="flex flex-col gap-1.5">
                                  {message.clarifyQuestions.map((q) => (
                                    <button
                                      key={q}
                                      type="button"
                                      onClick={() => onClarifyQuestion(q)}
                                      className={answerFirst ? 'min-h-9 text-left text-sm text-ds-text rounded-lg px-2.5 py-1.5 bg-white hover:border-ds-primary border border-ds-line' : 'text-left text-sm text-amber-950 rounded-md px-2 py-1.5 bg-white/70 hover:bg-white border border-amber-100'}
                                    >
                                      {q}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}

                            {!answerFirst && message.responseType === 'not_found' && (
                              <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600 space-y-2">
                                <p>{notFoundNotice(false)}</p>
                                {selectedCategories.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={onClearCategoryFilter}
                                    className="text-blue-700 underline underline-offset-2"
                                  >
                                    資料カテゴリの絞り込みを外す
                                  </button>
                                )}
                                {onOpenKbGap && (
                                  <button
                                    type="button"
                                    onClick={onOpenKbGap}
                                    className="text-blue-700 underline underline-offset-2"
                                  >
                                    ノウハウカードの候補にする
                                  </button>
                                )}
                              </div>
                            )}

                            {/* 見つからない時の定型文は、下の案内の見出しと同じ趣旨なので出さない（回答を先に出す表示のとき） */}
                            {!(answerFirst && message.responseType === 'not_found' && isStandardNotFoundText(message.content)) && (
                            <div className={answerFirst ? 'chat-markdown text-ds-text text-[0.8125rem] sm:text-[0.875rem]' : 'chat-markdown text-gray-800 text-[0.8125rem] sm:text-[0.875rem]'}>
                              {streamingMessageId === message.id ? (
                                <>
                                  <ReactMarkdown components={answerFirst ? answerFirstMarkdownComponents : markdownComponents} remarkPlugins={[remarkGfm]}>
                                    {displayMarkdown(streamingMessages[message.id] || '')}
                                  </ReactMarkdown>
                                  <span className={answerFirst ? 'inline-block w-2 h-5 bg-ds-primary ml-1 animate-pulse' : 'inline-block w-2 h-5 bg-blue-500 ml-1 animate-pulse'} />
                                </>
                              ) : (
                                <ReactMarkdown components={answerFirst ? answerFirstMarkdownComponents : markdownComponents} remarkPlugins={[remarkGfm]}>
                                  {/* 本文の資料名を、この回答の参考資料へのリンクにする（返した資料の名前だけ）。
                                      「資料名 p.N」は該当ページを開く。法令は法令チャットと同じ e-Gov の URL（lawCitation.sourceUrl）で、ページは付けない。 */}
                                  {/* オンのときは、資料名を番号の印にする（資料名は下の参考資料に番号つきで出す）。オフは資料名のリンクのまま */}
                                  {answerFirst
                                    ? numberCitedNames(
                                      displayMarkdown(resolveAssistantDisplayText(message.id, message.content, streamingMessageId, streamingMessages)),
                                      citationTargets,
                                    ).markdown
                                    : linkCitedNames(
                                      normalizeTableMarkdown(resolveAssistantDisplayText(message.id, message.content, streamingMessageId, streamingMessages)),
                                      citationTargets,
                                    )}
                                </ReactMarkdown>
                              )}
                              {/* 文字が出ている間の印（読み上げの対象にしない。動きを減らす設定では点滅しない） */}
                              {stream && stream.phase === 'answering' && (
                                <span className="inline-block h-2 w-2 rounded-full bg-ds-primary animate-pulse motion-reduce:animate-none" aria-hidden />
                              )}
                            </div>
                            )}
                            {/* 止めた・途切れたときの案内（届いた分は上に残す） */}
                            {stream && stream.notice && (
                              <p role="status" className="rounded-xl border border-ds-caution-line bg-ds-caution-box px-3 py-2 text-[0.8125rem] text-ds-caution">
                                {stream.notice}
                              </p>
                            )}
                            {/* 見つからない時の案内と次の一手（「じっくり調べる」は出さない。#206 D11） */}
                            {answerFirst && message.responseType === 'not_found' && (
                              <NotFoundPanel
                                standalone={isStandardNotFoundText(message.content)}
                                scopeText={searchedScopeText({
                                  model: selectedModel,
                                  categoryCount: selectedCategories.length,
                                  isLawMode,
                                })}
                                showActions={showNotFoundActions}
                                onRetryWithoutFilters={
                                  // 法令は絞り込みを使わないので出さない（隠れている通常モードの選択を消さない）
                                  !isLawMode && (selectedCategories.length > 0 || selectedModel)
                                    ? onRetryWithoutFilters
                                    : undefined
                                }
                                onRequestDocument={onRequestDocument}
                              />
                            )}
                            {answerFirst && message.responseType === 'not_found' && onOpenKbGap && (
                              <button
                                type="button"
                                onClick={onOpenKbGap}
                                className="min-h-9 text-left text-xs text-ds-primary-strong underline underline-offset-2"
                              >
                                ノウハウカードの候補にする
                              </button>
                            )}
                            {/* 本文を出し終えてから「根拠」を出す（参考資料の一覧と同じ条件） */}
                            {answerFirst && message.pageCandidates && message.pageCandidates.length > 0 &&
                              isAnswerSettled({
                                isStreaming: streamingMessageId === message.id,
                                shownLength: (streamingMessages[message.id] || '').length,
                                fullLength: message.content.length,
                              }) && showsCandidateList(message.responseType, true) && (
                              <PageCandidateList
                                candidates={message.pageCandidates}
                                responseType={message.responseType}
                                answerFirst={answerFirst}
                                hrefFor={(c) => documentHrefWithPage(c.sourceUri, c.pageNumber, { sessionId: currentSession, messageId: message.id })}
                              />
                            )}
                            {message.responseType === 'research' && (
                              <p className={answerFirst ? 'border-t border-ds-line pt-2 text-xs text-ds-sub' : 'border-t border-violet-200 pt-2 text-xs text-gray-600'}>
                                気づいた点を 👍👎 で教えてください
                              </p>
                            )}
                          </div>
                        ) : (
                          <p className={`whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed font-normal text-white`}>
                            {message.content}
                          </p>
                        )}
                      </div>

                      {isLawMode && message.role === 'assistant' && (
                        <p className={answerFirst ? 'mt-2 text-xs leading-relaxed text-ds-sub' : 'mt-2 text-xs leading-relaxed text-gray-500'}>
                          法令情報の出典は{' '}
                          <a
                            href="https://laws.e-gov.go.jp/"
                            target="_blank"
                            rel="noopener noreferrer"
                            className={answerFirst ? 'text-ds-primary-strong hover:underline' : 'text-blue-600 hover:underline'}
                          >
                            e-Gov法令検索
                          </a>
                          です。e-Gov XMLをもとにEle-Knowledgeが検索・回答用に加工しています。法的判断の前にリンク先の原文をご確認ください。
                        </p>
                      )}

                      {/* Citations */}
                      {message.role === 'assistant' && message.sourceDocuments && message.sourceDocuments.length > 0 &&
                       (!streamingMessageId || streamingMessageId !== message.id || (streamingMessages[message.id] || '').length >= message.content.length) && (() => {
                        // 前の回の資料は本文のリンクだけにし、参考資料の一覧には出さない（D13）
                        // 回答を先に出す表示では、「根拠」に出した資料を参考資料から除く（同じ資料を二度出さない）
                        // 候補の一覧を別に出さない回答では、参考資料にページを持たせ、該当ページを開けるようにする
                        const candidatesShown = showsCandidateList(message.responseType, answerFirst);
                        const uniqueDocs = docsNotInEvidence(
                          getUniqueDocs(listedSourceDocuments(message.sourceDocuments)),
                          candidatesShown ? message.pageCandidates : [],
                          answerFirst,
                        ).map((doc) => (answerFirst && !doc.lawCitation
                          ? {
                            ...doc,
                            pageNumber: pageForDocument(doc, message.pageCandidates),
                            pages: pagesForDocument(doc, message.pageCandidates),
                          }
                          : doc));
                        // 本文の番号（全文で数える。表示途中でも番号がずれないように）を行に付け、番号順に並べる
                        const listedDocs = answerFirst
                          ? orderDocsByCitation(uniqueDocs, docKey, citedByNumber)
                          : uniqueDocs;
                        if (!uniqueDocs.length) return null;
                        return (
                          <SourceDocumentList
                            docs={listedDocs}
                            isOpen={citationsOpen}
                            onToggle={onToggleCitations}
                            hrefFor={(doc, page) => {
                              if (doc.lawCitation) return safeExternalHref(doc.lawCitation.sourceUrl);
                              const ctx = { sessionId: currentSession, messageId: message.id };
                              const target = page ?? doc.pageNumber;
                              return answerFirst && typeof target === 'number'
                                ? documentHrefWithPage(doc.sourceUri, target, ctx)
                                : documentHref(doc.sourceUri, ctx);
                            }}
                            answerFirst={answerFirst}
                            streaming={streamUnfinished}
                          />
                        );
                      })()}

                      {/* ストリーミングの回答は、出そろって本物の id が付いてから操作を出す */}
                      {message.role === 'assistant' && !streamUnfinished && (
                        <ChatMessageFeedback
                          messageId={message.id}
                          timestamp={message.timestamp}
                          feedback={message.feedback}
                          feedbackReason={message.feedbackReason}
                          feedbackComment={message.feedbackComment}
                          copied={copied}
                          panelOpen={feedbackPanelOpen}
                          pendingComment={pendingComment}
                          busy={feedbackBusy}
                          onCopy={onCopy}
                          onGood={onGood}
                          onBad={onBad}
                          onReason={onReason}
                          onCommentChange={onCommentChange}
                          onCommentSubmit={onCommentSubmit}
                          onOpenPanel={onOpenPanel}
                          onClosePanel={onClosePanel}
                          answerFirst={answerFirst}
                        />
                      )}

                      {/* Timestamp (user) */}
                      {message.role === 'user' && (
                        <p className={answerFirst ? 'text-xs mt-1.5 text-white/80 text-right' : 'text-[0.6875rem] mt-1.5 text-blue-100 text-right'}>
                          {new Date(message.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}
                        </p>
                      )}
                    </div>
                  </div>
  );
}

/**
 * 回答を待っている間の「考え中...」の表示。オンのときは回答のカードと同じ白のカード（ds- の色）にする。
 */
export function ChatTypingIndicator({ answerFirst, notice = '' }: { answerFirst: boolean; notice?: string }) {
  // notice: 時間がかかっているときだけ添える検索の待ちの案内（いつ出すかは page.tsx が決める）
  const dotClass = answerFirst ? 'w-2.5 h-2.5 bg-ds-primary rounded-full animate-bounce' : 'w-2.5 h-2.5 bg-blue-500 rounded-full animate-bounce';
  return (
                  <div className="flex justify-start animate-fade-in">
                    <div className={answerFirst ? 'px-4 py-3 rounded-xl bg-white border border-ds-line' : 'px-4 py-3 rounded-2xl rounded-tl-md bg-white border border-gray-200 shadow-sm'}>
                      <div className="flex items-center gap-2.5">
                        <div className={answerFirst ? 'w-6 h-6 rounded-full bg-ds-primary-soft flex items-center justify-center animate-pulse' : 'w-6 h-6 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center animate-pulse'} aria-hidden>
                          <svg className={answerFirst ? 'w-3.5 h-3.5 text-ds-primary' : 'w-3.5 h-3.5 text-white'} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                          </svg>
                        </div>
                        <div className="flex gap-1.5">
                          <div className={dotClass} style={{ animationDelay: '0ms' }}></div>
                          <div className={dotClass} style={{ animationDelay: '150ms' }}></div>
                          <div className={dotClass} style={{ animationDelay: '300ms' }}></div>
                        </div>
                        <span className={answerFirst ? 'text-sm text-ds-sub ml-2' : 'text-sm text-gray-500 ml-2'}>考え中...</span>
                      </div>
                      <p role="status" aria-live="polite" className={answerFirst ? 'mt-2 text-xs text-ds-sub empty:hidden' : 'mt-2 text-xs text-gray-500 empty:hidden'}>
                        {notice}
                      </p>
                    </div>
                  </div>
  );
}
