export type LoginReason = 'expired';
export declare const LOGIN_REASON_EXPIRED: 'expired';
export declare const LOGIN_EXPIRED_NOTICE: string;
export declare function parseLoginReason(raw: string | readonly string[] | null | undefined): LoginReason | null;
export declare function buildLoginPath(next: string | null | undefined, reason?: string | null): string;
