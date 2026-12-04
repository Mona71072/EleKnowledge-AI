export type ApiErrorKind =
  | 'network'
  | 'unauthorized'
  | 'adminRequired'
  | 'forbidden'
  | 'notFound'
  | 'badRequest'
  | 'conflict'
  | 'rateLimited'
  | 'timeout'
  | 'unavailable'
  | 'serverError'
  | 'unknown';
export interface ApiFailure {
  status?: number | null;
  data?: unknown;
  network?: boolean;
}
export declare const API_ERROR_REASONS: Readonly<Record<ApiErrorKind, Readonly<{ cause: string; next: string }>>>;
export declare function apiErrorKind(failure: ApiFailure): ApiErrorKind;
export declare function japaneseServerText(data: unknown): string;
export declare function apiErrorMessage(what: string, failure: ApiFailure, options?: { serverText?: boolean }): string;
export declare class ApiRequestError extends Error {
  constructor(message: string, details?: { status?: number | null; errorName?: string | null });
  status?: number;
  errorName?: string;
}
export type TokenReadResult = { status: 'ok'; token: string } | { status: 'signedOut' } | { status: 'failed' };
export declare function requestApiJson<T>(options: {
  url: string;
  init?: RequestInit;
  what: string;
  readToken: () => Promise<TokenReadResult>;
  fetchImpl?: typeof fetch;
  describe?: (failure: ApiFailure) => string | null | undefined;
}): Promise<T>;
export declare function axiosFailure(err: unknown): ApiFailure;
