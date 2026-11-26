export type StreamPhase =
  | 'waiting' | 'accepted' | 'searching' | 'answering'
  | 'done' | 'error' | 'interrupted' | 'stopped' | 'unconfirmed' | 'timed_out';

export interface StreamEvent {
  event: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export interface StreamState {
  phase: StreamPhase;
  sessionId: string | null;
  modelFromQuestion: string | null;
  sourceCount: number | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sources: Record<string, any> | null;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: Record<string, any> | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error: Record<string, any> | null;
}

export type StreamOutcome =
  | { outcome: 'done' | 'error' | 'interrupted' | 'aborted' }
  | { outcome: 'unconfirmed'; errorName: string }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | { outcome: 'http_error'; status: number; body: any };

export declare function createSseParser(): { feed(chunk: string): StreamEvent[] };
export declare function initialStreamState(): StreamState;
export declare function reduceStreamEvent(state: StreamState, event: StreamEvent): StreamState;
export declare function markInterrupted(state: StreamState): StreamState;
export declare function markStopped(state: StreamState): StreamState;
export declare function markUnconfirmed(state: StreamState): StreamState;
export declare function markTimedOut(state: StreamState, sessionId?: string | null): StreamState;
export declare function isGatewayTimeout(status: unknown): boolean;
export declare function hasSavedAnswerFor(savedMessages: unknown, clientRequestId: unknown): boolean;
/** 会話の読み込み直しの結果。ok は画面へ反映した、failed は反映しなかった（失敗・後の呼び出しに追い越された）、auth は認証切れ */
export type SessionLoadResult = 'ok' | 'failed' | 'auth';
export interface ViewTracker {
  generation(): number;
  advance(): void;
  issue(): string;
  isSameView(id: unknown): boolean;
}
export declare function createViewTracker(makeId?: () => string): ViewTracker;
export declare function recoverSavedAnswer(options: {
  clientRequestId: unknown;
  attempts: number;
  wait: () => Promise<unknown>;
  isCurrent: () => boolean;
  fetchHistory: () => Promise<unknown>;
  reload: () => Promise<SessionLoadResult>;
  isAuthError: (err: unknown) => boolean;
  stepDeadline?: () => Promise<unknown>;
  isExpired?: () => boolean;
}): Promise<'recovered' | 'gave_up' | 'left' | 'auth'>;
export declare function refreshSessionsWhileWaiting(options: {
  attempts: number;
  wait: () => Promise<unknown>;
  isCurrent: () => boolean;
  listSessionIds: () => Promise<unknown[]>;
  refresh: () => Promise<unknown>;
  isAuthError: (err: unknown) => boolean;
  stepDeadline?: () => Promise<unknown>;
}): Promise<{ outcome: 'finished' | 'left' | 'auth'; refreshes: number }>;
export declare function isFinished(state: StreamState | null | undefined): boolean;
export declare function streamStatusLabel(state: StreamState, elapsedSeconds?: number): string;
export declare function streamNotice(state: StreamState, recovering?: boolean): string;
export declare function readRagStream(options: {
  url: string;
  token: string;
  payload: object;
  signal?: AbortSignal;
  onEvent: (event: StreamEvent) => void;
  fetchImpl?: typeof fetch;
}): Promise<StreamOutcome>;

export interface StreamMessagePatch {
  content: string;
  responseType?: 'clarify' | 'pages' | 'not_found' | 'research';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pageCandidates?: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sourceDocuments?: any[];
  citations?: string[];
  clarifyQuestions?: string[];
  stream: { phase: StreamPhase; label: string; notice: string };
}

export type StreamingAudience = 'all' | 'admin' | 'off';
export declare function streamingAudience(value: string | undefined): StreamingAudience;
export declare function canUseStreaming(audience: StreamingAudience, isAdmin: boolean): boolean;
export declare function streamMessagePatch(
  state: StreamState, elapsedSeconds?: number, recovering?: boolean,
): StreamMessagePatch;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare function isStreamRouteMissing(status: number, body: any): boolean;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare function isStreamNotAllowed(status: number, body: any): boolean;
