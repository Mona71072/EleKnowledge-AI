import { Tag } from '@/components/ui/Tag';
import { candidateMeta, evidenceHeading, isCautionEvidence } from '@/lib/answer-evidence.mjs';

export interface PageCandidate {
  documentName: string;
  category?: string;
  modelType?: string;
  pageNumber?: number;
  sourceUri: string;
  relevance: number;
  snippet?: string | null;
  lowConfidence?: boolean;
}

interface PageCandidateListProps {
  candidates: PageCandidate[];
  responseType?: string;
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）。百分率と弱い候補の旧表記を出さない */
  answerFirst: boolean;
  /** 候補の資料を開く URL（引用を開いた記録の文脈は呼び出し側が持つ） */
  hrefFor: (candidate: PageCandidate) => string | undefined;
}

/** 回答に付く資料の候補（該当ページ）の一覧。見出しと補足の文言は answer-evidence.mjs が決める。 */
export function PageCandidateList({ candidates, responseType, answerFirst, hrefFor }: PageCandidateListProps) {
  if (!candidates.length) return null;
  if (answerFirst) {
    // 画面の共通デザイン基準（design-2026-11-19-screen-design-standard.md）に合わせた表示
    return (
      <div className="space-y-2 border-t border-ds-line pt-3 text-ds-text">
        <p className="text-sm font-bold">{evidenceHeading(responseType, candidates, true)}</p>
        <ul className="space-y-2">
          {candidates.map((c, idx) => {
            // 開ける URL が無い候補（sourceUri が無い、検証で落ちた）は、リンクの見た目にしない
            const href = hrefFor(c);
            const rowClass = 'flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-ds-line bg-white px-3 py-2.5 text-sm text-ds-text';
            const content = (
              <>
                <span className={`min-w-0 flex-1 font-medium ${href ? 'text-ds-primary' : ''}`}>{c.documentName}</span>
                <span className="whitespace-nowrap text-xs text-ds-sub">
                  {candidateMeta({ ...c, lowConfidence: false }, true)}
                </span>
                {c.lowConfidence ? <Tag tone="caution">関連は弱い</Tag> : null}
                {c.snippet ? <span className="line-clamp-2 w-full text-xs text-ds-sub">{c.snippet}</span> : null}
              </>
            );
            return (
              <li key={`${c.sourceUri}-${idx}`}>
                {href ? (
                  <a href={href} target="_blank" rel="noopener noreferrer" className={`${rowClass} hover:bg-ds-ground`}>
                    {content}
                  </a>
                ) : (
                  <div className={rowClass}>{content}</div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }
  const caution = isCautionEvidence(responseType, candidates);
  return (
    <div className={`rounded-lg border p-3 space-y-2 ${caution ? 'border-amber-200 bg-amber-50/60' : 'border-blue-200 bg-blue-50/60'}`}>
      <p className={`text-xs font-semibold ${caution ? 'text-amber-900' : 'text-blue-900'}`}>
        {evidenceHeading(responseType, candidates, false)}
      </p>
      <ul className="space-y-2">
        {candidates.map((c, idx) => {
          const href = hrefFor(c);
          return (
            <li key={`${c.sourceUri}-${idx}`} className="text-sm">
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-700 hover:underline">
                  {c.documentName}
                </a>
              ) : (
                <span className="font-medium text-gray-700">{c.documentName}</span>
              )}
              <span className="text-gray-600 text-xs ml-2">{candidateMeta(c, false)}</span>
              {c.snippet ? <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">{c.snippet}</p> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
