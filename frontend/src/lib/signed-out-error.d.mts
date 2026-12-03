export declare const SIGNED_OUT_ERROR_NAMES: readonly string[];
export declare const PAGE_LOAD_FAILED_MESSAGE: string;
export declare function isSignedOutError(err: unknown): boolean;
export type AuthSessionResult<T> = { status: 'ok'; session: T } | { status: 'signedOut' } | { status: 'failed' };
export declare function readAuthSession<T>(fetchSession: () => Promise<T>): Promise<AuthSessionResult<T>>;
