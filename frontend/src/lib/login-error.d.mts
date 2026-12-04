export type LoginErrorKind =
  | 'wrongCredentials'
  | 'attemptsExceeded'
  | 'userDisabled'
  | 'userNotFound'
  | 'notConfirmed'
  | 'resetRequired'
  | 'tooManyRequests'
  | 'network'
  | 'alreadySignedIn'
  | 'incompleteStep'
  | 'unknown';
export declare const LOGIN_ERROR_MESSAGES: Readonly<Record<LoginErrorKind, string>>;
export declare function loginErrorMessage(err: unknown): string;
export type LoginNextStep =
  | { kind: 'done' }
  | { kind: 'confirmSignUp'; message: string }
  | { kind: 'resetPassword'; message: string }
  | { kind: 'blocked'; message: string };
export declare function loginNextStep(result: unknown): LoginNextStep;
