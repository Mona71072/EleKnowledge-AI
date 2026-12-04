export declare const SEARCH_WAIT_NOTICE_AFTER_MS: number;
export declare const SEARCH_IDLE_THRESHOLD_MS: number;
export declare const SEARCH_WAIT_NOTICE_TEXT: string;
export declare function isSearchWaitNoticeTarget(input: {
  isLawMode: boolean;
  lastSearchedAnswerAt: number | null;
  sentAt: number;
}): boolean;
export declare function isSearchedResponse(responseType: string | undefined): boolean;
export declare function searchWaitNotice(elapsedMs: number): string;
