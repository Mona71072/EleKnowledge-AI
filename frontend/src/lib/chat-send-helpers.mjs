// チャット画面の送信から切り出した、画面の state に触らない小さな関数（2026-12）

/**
 * 送る絞り込み。法令モードは絞り込まない。
 * @param {boolean} isLawMode
 * @param {string[]} selectedCategories
 * @param {string} selectedModel
 */
export function effectiveChatFilters(isLawMode, selectedCategories, selectedModel) {
  return isLawMode ? {} : {
    category: selectedCategories.length > 0 ? selectedCategories : undefined,
    modelType: selectedModel || undefined,
  };
}

/**
 * じっくり調べるの受付の応答から、最初の調べる状態を作る（進み具合は 0 から）。
 * @param {{ jobId: string, sessionId?: string, status?: string }} data
 */
export function initialResearchJob(data) {
  return {
    jobId: data.jobId,
    sessionId: data.sessionId,
    status: data.status || 'queued',
    stage: 'queued',
    progress: { step: 0, totalSteps: 6, searchesDone: 0, searchesTotal: 0 },
  };
}
