export declare const CHAT_QUERY_MAX_LENGTH: 2000;
export declare const SERVER_MESSAGE_ERROR_NAMES: readonly string[];
export type ChatSendErrorKind =
  | 'network'
  | 'tooLong'
  | 'emptyQuery'
  | 'badRequest'
  | 'forbidden'
  | 'sessionNotFound'
  | 'rateLimited'
  | 'serverError'
  | 'unavailable'
  | 'timeout'
  | 'unknown';
export declare const CHAT_SEND_ERROR_MESSAGES: Readonly<Record<ChatSendErrorKind, string>>;
export declare function chatSendErrorMessage(err: unknown, options?: { query?: string | null }): string;
export declare function chatStreamHttpErrorMessage(status: number, body: unknown, query?: string | null): string;
export declare function chatStreamErrorEventMessage(error: unknown): string;
export declare const RESEARCH_SEND_ERROR_MESSAGES: Readonly<{
  DailyLimitExceeded: string;
  ResearchAlreadyRunning: string;
  ResearchUnavailable: string;
}>;
export declare function isChatQueryTooLong(query: string | null | undefined): boolean;
