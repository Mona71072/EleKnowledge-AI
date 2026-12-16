import type { ResearchJobStatus } from './research-polling.mjs';

export function effectiveChatFilters(
  isLawMode: boolean,
  selectedCategories: string[],
  selectedModel: string,
): { category?: string[]; modelType?: string };

export function initialResearchJob(data: { jobId: string; sessionId?: string; status?: string }): ResearchJobStatus;
