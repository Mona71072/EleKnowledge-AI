import { Tag } from '@/components/ui/Tag';
import { primaryCategory, relevanceBadge, sourceDocumentLabel } from '@/lib/answer-evidence.mjs';

export interface SourceDocumentItem {
  documentName: string;
  title?: string;
  sourceUri: string;
  /** 資料の種類。KB によっては 1 つの資料に 2 つ付き、配列で届く */
  category?: string | string[];
  /** 開くページ（分かるときだけ） */
  pageNumber?: number;
  /** 行に出すページの一覧（検索で当たったページ。順位の順） */
  pages?: number[];
  /** 本文の出典の番号（本文で引いた資料だけ） */
  citeNumber?: number;
  relevance: number;
  lawCitation?: {
    lawTitle: string;
    lawNumber: string;
    provisionReference?: string;
    effectiveDate: string;
    sourceUrl: string;
  };
  /** 法令の出典だけ: 参照として本文の全文を取得したか（full）、検索で当たった部分だけか（partial） */
  referenceCoverage?: string;
  referenceCoverageReason?: string;
}

/**
 * 法令の出典の行に添える「全文／一部」の印（設計 2026-11-20 rag-streaming 10.3）。
 * 取得した参照本文の範囲であり、法令全体の網羅や法的な正しさの認定ではない（docs/api/legal-chat.md）。
 * 出典は回答より先に出る（ストリームの sources）ので、「回答に使った」とは書かない。別表の出典もあるので「条文」とも書かない。
 * 法令でない資料と、値の無い・知らない値の出典には何も出さない。
 */
export function lawCoverageNote(doc: Pick<SourceDocumentItem, 'lawCitation' | 'referenceCoverage'>) {
  if (!doc.lawCitation) return null;
  if (doc.referenceCoverage === 'full') {
    return { label: '全文を参照', title: 'この出典の参照範囲は、本文の全文です' };
  }
  if (doc.referenceCoverage === 'partial') {
    return {
      label: '一部を参照',
      title: 'この出典の参照範囲は、本文の一部です。全文は e-Gov で確認してください',
    };
  }
  return null;
}

interface SourceDocumentListProps {
  /** 一覧に出す資料（重複と「根拠」に出した資料は、呼び出し側で除いておく） */
  docs: SourceDocumentItem[];
  /** 4 件目以降を開いているか */
  isOpen: boolean;
  onToggle: () => void;
  /** 資料を開く URL（法令は呼び出し側が e-Gov の URL を返す）。page を渡すとそのページを開く */
  hrefFor: (doc: SourceDocumentItem, page?: number) => string | undefined;
  /** 回答を先に出す表示（NEXT_PUBLIC_ANSWER_FIRST=on）。画面の共通デザイン基準の見た目にする */
  answerFirst: boolean;
  /** 回答の文字が届いている途中。引いた資料が増えるたびに一覧が縮まないよう、先頭 3 件は出したままにする */
  streaming?: boolean;
}

const PRIMARY_COUNT = 3;
// 本文の出典の印（ChatMarkdown の CITATION_MARK_CLASS）と同じ形・同じ色（薄い地の丸に小さめの数字）
const CITATION_NUMBER_CLASS =
  'inline-flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full bg-ds-line px-1.5 text-[0.6875rem] font-medium leading-none text-ds-sub';

const DocIcon = ({ className }: { className: string }) => (
  <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
  </svg>
);

/**
 * 回答の「参考資料」の一覧。先頭 3 件を出し、残りは「さらに N 件表示」で開く。
 * オフのときの見た目は、切り出す前の chat/page.tsx と同じ。
 */
export function SourceDocumentList({ docs, isOpen, onToggle, hrefFor, answerFirst, streaming = false }: SourceDocumentListProps) {
  if (!docs.length) return null;
  // 本文で引いた資料（番号つき）は全部出す。本文の番号から行を探せなくなるため、畳まない
  const citedCount = answerFirst ? docs.filter((doc) => typeof doc.citeNumber === 'number').length : 0;
  const primaryCount = citedCount > 0 ? citedCount : PRIMARY_COUNT;
  // 文字が届いている途中は、引いた資料が 1 件でも先頭 3 件を出したままにする（一覧が縮んで動かないように）
  const shownCount = streaming ? Math.max(primaryCount, PRIMARY_COUNT) : primaryCount;
  const primaryDocs = docs.slice(0, shownCount);
  const extraDocs = docs.slice(shownCount);

  if (answerFirst) {
    // 同じ資料の複数ページが検索で当たることがあるので、ページごとに開けるようにする（行全体は 1 つのリンクにしない）
    const row = (doc: SourceDocumentItem, key: string) => {
      const pages = doc.lawCitation ? [] : doc.pages ?? (typeof doc.pageNumber === 'number' ? [doc.pageNumber] : []);
      const coverage = lawCoverageNote(doc);
      // 開ける URL が無い資料（sourceUri が無い、検証で落ちた）は、リンクの見た目にしない。名前とページは文字で出す
      const nameHref = hrefFor(doc, pages[0]);
      return (
        <div
          key={key}
          className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-ds-line bg-white px-3 py-2 text-sm text-ds-text"
        >
          {typeof doc.citeNumber === 'number' ? (
            <span className={CITATION_NUMBER_CLASS} aria-label={`本文の出典 ${doc.citeNumber}`}>{doc.citeNumber}</span>
          ) : null}
          {/* 技術資料には印を付けない（種類は行の右の資料の種類で分かる）。法令だけ印で区別する */}
          {doc.lawCitation ? <Tag tone="law">法令</Tag> : null}
          {nameHref ? (
            <a
              href={nameHref}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-[10rem] flex-1 break-words py-0.5 font-medium text-ds-primary hover:underline"
            >
              {sourceDocumentLabel(doc)}
            </a>
          ) : (
            <span className="min-w-[10rem] flex-1 break-words py-0.5 font-medium">{sourceDocumentLabel(doc)}</span>
          )}
          {doc.lawCitation ? (
            <span className="whitespace-nowrap text-xs text-ds-sub">施行 {doc.lawCitation.effectiveDate}</span>
          ) : primaryCategory(doc.category) ? (
            <span className="whitespace-nowrap text-xs text-ds-sub">{primaryCategory(doc.category)}</span>
          ) : null}
          {coverage ? (
            <span className="whitespace-nowrap text-xs text-ds-sub" title={coverage.title}>{coverage.label}</span>
          ) : null}
          {pages.map((page) => {
            const pageHref = hrefFor(doc, page);
            return pageHref ? (
              <a
                key={page}
                href={pageHref}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${sourceDocumentLabel(doc)} の ${page} ページを開く`}
                className="inline-flex min-h-7 items-center whitespace-nowrap rounded-lg border border-ds-line px-2 text-xs text-ds-primary hover:bg-ds-primary-soft"
              >
                p.{page}
              </a>
            ) : (
              <span key={page} className="inline-flex min-h-7 items-center whitespace-nowrap px-2 text-xs text-ds-sub">
                p.{page}
              </span>
            );
          })}
        </div>
      );
    };
    return (
      <div className="mt-3 space-y-2 border-t border-ds-line pt-3 text-ds-text">
        <p className="text-sm font-bold">参考資料</p>
        <div className="space-y-2">
          {primaryDocs.map((doc, idx) => row(doc, `${doc.sourceUri || doc.documentName}-${idx}`))}
          {extraDocs.length > 0 && (
            <>
              <button
                type="button"
                onClick={onToggle}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-sm text-ds-primary hover:bg-ds-primary-soft"
                aria-expanded={isOpen}
              >
                <svg className={`h-4 w-4 transition-transform ${isOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
                {isOpen ? '折りたたむ' : citedCount > 0 ? `本文で引いていない資料 ${extraDocs.length} 件` : `さらに ${extraDocs.length} 件表示`}
              </button>
              {isOpen && extraDocs.map((doc, idx) => row(doc, `${doc.sourceUri || doc.documentName}-extra-${idx}`))}
            </>
          )}
        </div>
      </div>
    );
  }

  const legacyRow = (doc: SourceDocumentItem, key: string) => {
    const badge = relevanceBadge(doc.relevance, false);
    const coverage = lawCoverageNote(doc);
    const href = hrefFor(doc);
    const content = (
      <>
        <DocIcon className={`w-4 h-4 flex-shrink-0 ${href ? 'group-hover:scale-110 transition-transform' : ''}`} />
        <span className="truncate flex-1">{sourceDocumentLabel(doc)}</span>
        {doc.lawCitation && (
          <span className="shrink-0 text-[0.6875rem] text-gray-500">施行 {doc.lawCitation.effectiveDate}</span>
        )}
        {coverage && (
          <span className="shrink-0 text-[0.6875rem] text-gray-500" title={coverage.title}>{coverage.label}</span>
        )}
        {badge && <span className="text-gray-500 text-xs bg-gray-100 px-2 py-0.5 rounded-full">{badge}</span>}
      </>
    );
    // 開ける URL が無い資料は、リンクの見た目にしない
    if (!href) {
      return (
        <div key={key} className="flex items-center gap-2 text-sm text-gray-700 p-1.5">
          {content}
        </div>
      );
    }
    return (
      <a
        key={key}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-2 text-sm text-blue-600 hover:text-blue-700 hover:underline transition-all duration-200 p-1.5 rounded-lg hover:bg-blue-50 group"
      >
        {content}
      </a>
    );
  };

  return (
    <div className="mt-3 pt-2 border-t border-gray-200 space-y-1.5">
      <p className="text-sm font-semibold text-gray-700 mb-2.5 flex items-center gap-1.5">
        <DocIcon className="w-4 h-4 text-blue-600" />
        参考資料
      </p>
      <div className="space-y-1.5">
        {primaryDocs.map((doc, idx) => legacyRow(doc, `${doc.sourceUri || doc.documentName}-${idx}`))}

        {extraDocs.length > 0 && (
          <div className="space-y-1.5">
            <button
              onClick={onToggle}
              className="text-sm text-blue-600 hover:text-blue-700 flex items-center gap-1.5"
              aria-expanded={isOpen}
            >
              <svg className={`w-4 h-4 transition-transform ${isOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
              {isOpen ? '折りたたむ' : `さらに ${extraDocs.length} 件表示`}
            </button>
            {isOpen && (
              <div className="space-y-1.5">
                {extraDocs.map((doc, idx) => legacyRow(doc, `${doc.sourceUri || doc.documentName}-extra-${idx}`))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
