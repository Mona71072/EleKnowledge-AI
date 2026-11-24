export interface EvidenceCandidate {
  category?: string;
  pageNumber?: number;
  relevance?: number;
  lowConfidence?: boolean;
}
export declare function isAnswerFirstEnabled(value: unknown): boolean;
export declare function isCautionEvidence(responseType: unknown, candidates: unknown): boolean;
export declare function evidenceHeading(responseType: unknown, candidates: unknown, answerFirst: boolean): string;
export declare function candidateMeta(candidate: EvidenceCandidate, answerFirst: boolean): string;
export declare function relevanceBadge(relevance: unknown, answerFirst: boolean): string | null;
export declare function notFoundNotice(answerFirst: boolean): string;
export declare function showsCandidateList(responseType: unknown, answerFirst: boolean): boolean;
export declare function pageForDocument(
  doc: { sourceUri?: string; pageNumber?: number },
  candidates: unknown,
): number | undefined;
export declare function pagesForDocument(
  doc: { sourceUri?: string; pageNumber?: number },
  candidates: unknown,
): number[];
export declare function orderDocsByCitation<T extends object>(
  docs: T[],
  keyOf: (doc: T) => string,
  cited: Array<{ key: string; number: number; pages: number[] }>,
): Array<T & { citeNumber?: number; pages?: number[] }>;
export declare function sourceDocumentLabel(doc: {
  documentName: string;
  title?: string;
  lawCitation?: { lawTitle: string; lawNumber: string; provisionReference?: string };
}): string;
export declare function searchedScopeText(filters: {
  model?: string;
  categoryCount?: number;
  isLawMode?: boolean;
}): string;
export declare function questionBefore(
  messages: Array<{ role?: string; content?: string }>,
  index: number,
): string;
export declare function documentRequestDraft(question: string): string;
export declare function isStandardNotFoundText(content: unknown): boolean;
export declare function modelChipLabel(label: string, fromQuestion: boolean, answerFirst: boolean): string;
export declare function docsNotInEvidence<T extends { sourceUri?: string }>(
  docs: T[],
  candidates: unknown,
  answerFirst: boolean,
): T[];
export declare function isAnswerSettled(state: {
  isStreaming: boolean;
  shownLength: number;
  fullLength: number;
}): boolean;
export declare function emptyStateText(
  answerFirst: boolean,
  isLawMode: boolean,
): { heading: string; description: string };
export declare function primaryCategory(category: unknown): string;
