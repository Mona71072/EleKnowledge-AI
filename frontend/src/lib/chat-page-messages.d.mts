export type ChatPageMessageKey =
  | 'listFailed'
  | 'listNetwork'
  | 'openFailed'
  | 'openNetwork'
  | 'openNotFound'
  | 'deleteFailed'
  | 'deleteNetwork'
  | 'deleteSignedOut'
  | 'deleteConfirm'
  | 'noticesFailed'
  | 'copyFailed'
  | 'sessionsEmpty'
  | 'sessionsUnavailable'
  | 'readOnlyNotice'
  | 'readOnlyPlaceholder';
export declare const CHAT_PAGE_MESSAGES: Readonly<Record<ChatPageMessageKey, string>>;
export declare const RESEARCH_STATUS_MESSAGES: Readonly<{ dispatchTimeout: string; unavailable: string; failed: string }>;
export declare function chatLoadErrorMessage(action: 'list' | 'open' | 'delete', err: unknown): string;
