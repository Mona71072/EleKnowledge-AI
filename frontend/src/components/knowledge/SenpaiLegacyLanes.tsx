'use client';

import Link from 'next/link';
import type { SenpaiChatLane, SenpaiChatTurn } from '@/lib/knowledge-senpai-chat.mjs';
import { SenpaiMarkdown, type SenpaiLinkTarget } from './SenpaiMarkdown';
import { KnowhowReferences } from './SenpaiKnowhowReferences';
import { breakBeforeNoticeMarks } from '@/lib/knowhow-card-view.mjs';
import { knowhowCardAnchor, lawCitationNames } from '@/lib/citation-links.mjs';
import { buildChatSessionHref } from '@/lib/chat-session-link.mjs';
import {
  researchSourceHref,
  type KnowledgeResearchMode,
  type ResearchCitationSource,
} from '@/lib/knowledge-research.mjs';

const NO_REFS: ReadonlySet<string> = new Set();

// 旧来の2レーン（技術KB・法令KB）表示。新しい画面と同じ控えめな見た目で、機能は変えない。

function sourceTitle(source: ResearchCitationSource, mode: KnowledgeResearchMode) {
  return mode === 'law'
    ? source.lawCitation?.lawTitle || source.title || source.documentName || '法令資料'
    : source.title || source.documentName || '技術資料';
}

/** 回答ごとの、カードへのアンカーの接頭辞（同じ画面に複数の相談が並ぶため、回答の識別子を入れる）。 */
function cardPrefix(answer: import('@/lib/knowledge-research.mjs').ResearchAnswer, mode: KnowledgeResearchMode) {
  return `lane-${mode}-${String(answer.messageId || 'answer').replace(/[^A-Za-z0-9-]/gu, '-')}`;
}

/** `label` を渡すと、その名前で表示し、該当なしでもサーバーの本文（注意・定型文）を出す（先輩チャットのノウハウだけの回答）。 */
/** 本文の資料名（返した資料）とカード名（参照したノウハウ）を、出典・カードへのリンクにする一覧。 */
function laneLinkTargets(answer: import('@/lib/knowledge-research.mjs').ResearchAnswer, mode: KnowledgeResearchMode): SenpaiLinkTarget[] {
  const documents = (answer.sourceDocuments || []).map((source) => ({
    names: source.lawCitation
      ? lawCitationNames(source.documentName, source.lawCitation.lawTitle || source.title, source.lawCitation.provisionReference)
      : [source.documentName, source.title],
    href: researchSourceHref(source, mode), provision: source.lawCitation?.provisionReference,
  }));
  const cards = mode === 'normal' ? (answer.knowhow?.matches || []).map((match) => ({
    names: [match.title], href: `#${knowhowCardAnchor(cardPrefix(answer, mode), match.knowledgeId)}`,
  })) : [];
  return [...cards, ...documents];
}

export function LaneReply({ lane, mode, selectedModel, label }: { lane: SenpaiChatLane; mode: KnowledgeResearchMode; selectedModel?: string; label?: string }) {
  const name = label ?? (mode === 'law' ? '法令KB' : '技術KB');
  if (lane.status === 'loading') return <p role="status" className="text-sm text-gray-600">{name}を検索しています…</p>;
  if (lane.status === 'error') return <p role="alert" className="text-sm text-red-700">{lane.message || `${name}への問い合わせに失敗しました。設定・通信状態を確認してください。`}</p>;
  if (lane.status === 'cancelled') return <p role="status" className="text-sm text-gray-600">{name}への検索は中止されました。</p>;
  if (lane.status === 'paused') return <p role="status" className="text-sm text-gray-500">{lane.message || `${name}への続きの質問を停止しています。新しい相談を始めてください。`}</p>;

  const answer = lane.answer;
  if (!answer) return <p className="text-sm text-gray-600">{name}から回答がありません。</p>;
  const sources = answer.sourceDocuments || [];
  const candidates = answer.pageCandidates || [];
  return (
    <div className="space-y-3">
      {answer.responseType === 'not_found' && !label ? (
        <p className="text-sm text-gray-900">このKBでは該当情報を確認できませんでした。</p>
      ) : answer.responseType === 'clarify' ? (
        <div className="text-sm text-gray-900">
          <p className="font-semibold">条件の確認が必要です</p>
          {answer.clarifyQuestions.length > 0 && <ul className="mt-2 list-disc space-y-1 pl-5">{answer.clarifyQuestions.map((question, index) => <li key={`${index}-${question}`}>{question}</li>)}</ul>}
        </div>
      ) : (
        answer.content
          ? <SenpaiMarkdown markdown={breakBeforeNoticeMarks(answer.content)} knownRefs={NO_REFS} anchorPrefix={`lane-${mode}`} variant="plain" linkTargets={laneLinkTargets(answer, mode)} />
          : <p className="text-sm leading-6 text-gray-800">回答本文がありません。</p>
      )}
      {mode === 'normal' && <KnowhowReferences answer={answer} selectedModel={selectedModel} anchorPrefix={cardPrefix(answer, 'normal')} />}
      {sources.length > 0 && (
        <div className="border-t border-gray-200 pt-2">
          <h5 className="mb-1 text-xs font-medium text-gray-500">{mode === 'law' ? '法令の出典' : '技術資料の出典'}</h5>
          <ul className="space-y-1 text-xs">
            {sources.map((source, index) => {
              const href = researchSourceHref(source, mode);
              return (
                <li key={`${source.documentName || source.title || mode}-${index}`} className="break-words">
                  {href
                    ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-gray-800 underline underline-offset-2">{sourceTitle(source, mode)}{source.pageNumber ? ` · ${source.pageNumber}ページ` : ''}</a>
                    : <span className="text-gray-700">{sourceTitle(source, mode)}（安全なリンクを確認できません）</span>}
                  {mode === 'law' && source.lawCitation && <dl className="mt-1 grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-gray-600">
                    {source.lawCitation.lawNumber && <><dt className="text-gray-500">法令番号</dt><dd>{source.lawCitation.lawNumber}</dd></>}
                    {(source.lawCitation.provisionReference || source.lawCitation.provisionType) && <><dt className="text-gray-500">条文</dt><dd>{source.lawCitation.provisionReference || source.lawCitation.provisionType}</dd></>}
                    {source.lawCitation.effectiveDate && <><dt className="text-gray-500">施行日</dt><dd>{source.lawCitation.effectiveDate}</dd></>}
                  </dl>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {candidates.length > 0 && (
        <div className="border-t border-gray-200 pt-2">
          <h5 className="mb-1 text-xs font-medium text-gray-500">ページ候補（参考）</h5>
          <ul className="space-y-1 text-xs">
            {candidates.map((source, index) => {
              const href = researchSourceHref(source, mode);
              const title = `${sourceTitle(source, mode)}${source.pageNumber ? ` · ${source.pageNumber}ページ` : ''}`;
              return <li key={`${source.documentName || source.title || mode}-candidate-${index}`} className="break-words">{href ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-gray-800 underline underline-offset-2">{title}</a> : <span className="text-gray-700">{title}（安全なリンクを確認できません）</span>}{source.snippet && <p className="mt-1 whitespace-pre-wrap text-gray-600">{source.snippet}</p>}</li>;
            })}
          </ul>
        </div>
      )}
      {answer.sessionId && !label && (
        <Link href={buildChatSessionHref(answer.sessionId, mode)} className="inline-flex text-xs text-gray-500 underline underline-offset-2">
          {mode === 'law' ? '法令チャットの履歴を開く' : '技術チャットの履歴を開く'}
        </Link>
      )}
    </div>
  );
}

function canSynthesize(turn: SenpaiChatTurn, running: boolean, synthesisEnabled: boolean) {
  const lanes = [turn.normal, turn.law];
  return synthesisEnabled && !running && Boolean(turn.senpaiTurnId)
    && lanes.every((lane) => lane.status !== 'loading')
    && lanes.some((lane) => lane.status === 'success')
    && turn.synthesis?.status !== 'loading' && turn.synthesis?.status !== 'success';
}

export function SynthesisSection({ turn, running, onSynthesize, synthesisEnabled }: {
  turn: SenpaiChatTurn;
  running: boolean;
  synthesisEnabled: boolean;
  onSynthesize: (turnId: number) => void;
}) {
  const synthesis = turn.synthesis;
  const button = canSynthesize(turn, running, synthesisEnabled) && (
    <button type="button" onClick={() => onSynthesize(turn.id)} className="min-h-8 rounded-full border border-gray-300 bg-white px-3 text-xs text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">工技先輩のまとめを作る</button>
  );
  if (!synthesis) return button ? <div className="mb-3">{button}</div> : null;
  if (synthesis.status === 'loading') return <p role="status" className="mb-3 text-sm text-gray-500">まとめを作成しています…</p>;
  if (synthesis.status === 'error') {
    return (
      <div className="mb-3 space-y-2">
        <p role="alert" className="text-sm text-red-700">{synthesis.message || 'まとめを作成できませんでした。時間をおいて再度お試しください。'}</p>
        {button}
      </div>
    );
  }
  const inputs = synthesis.inputs;
  return (
    <section aria-label="工技先輩のまとめ" className="mb-3 rounded-2xl bg-gray-50 p-4">
      <h4 className="text-sm font-semibold text-gray-900">工技先輩のまとめ（試作・開発中）</h4>
      <p className="mt-1 text-xs leading-5 text-gray-500">下の2つの回答を組み合わせただけの文章です。内容は必ず各回答の出典で確認してください。ノウハウは未承認の参考情報で、根拠にはなりません。</p>
      <SenpaiMarkdown markdown={synthesis.content ?? ''} knownRefs={NO_REFS} anchorPrefix="synthesis" variant="plain" className="mt-3" />
      {inputs && (
        <p className="mt-3 text-xs text-gray-500">
          {!inputs.normal && '技術KBの回答は使っていません。'}{!inputs.law && '法令KBの回答は使っていません。'}
          {inputs.knowhowCount > 0 && `ノウハウ候補${inputs.knowhowCount}件を参考として含めています。`}
        </p>
      )}
    </section>
  );
}
