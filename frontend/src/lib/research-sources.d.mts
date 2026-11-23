export type ResearchSource = 'document' | 'law' | 'knowhow';
export declare const RESEARCH_SOURCE_LABELS: Record<ResearchSource, string>;
export declare function availableResearchSources(quota: unknown): ResearchSource[];
export declare function normalizeResearchSources(
  selected: ResearchSource[],
  available: ResearchSource[],
): ResearchSource[];
export declare function toggleResearchSource(
  selected: ResearchSource[],
  source: ResearchSource,
  available: ResearchSource[],
): ResearchSource[];
export declare function listedSourceDocuments<T extends { round?: string }>(documents: T[] | undefined): T[];
