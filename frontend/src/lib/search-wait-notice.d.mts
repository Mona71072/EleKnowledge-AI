export declare const SEARCH_WAIT_NOTICE_AFTER_MS: number;
export declare const SEARCH_IDLE_BEFORE_NOTICE_MS: number;
export declare const SEARCH_WAIT_NOTICE_TEXT: string;
export declare function isSharedKbSearchAnswer(answer: {
  isLawMode: boolean;
  responseType?: string | null;
}): boolean;
export declare function shouldOfferSearchWaitNotice(input: {
  isLawMode: boolean;
  isResearch: boolean;
  lastSearchAnswerAt: number | null;
  now: number;
}): boolean;
export declare function searchWaitNotice(elapsedMs: number): string;
