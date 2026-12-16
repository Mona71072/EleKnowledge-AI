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
  /** 検索の段階が長くなった（markSearchSlow） */
  searchSlow: boolean;
  /** 検索が終わった（stage search done を受け取った）。この後は searchSlow を立てない */
  searchDone: boolean;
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
  /** 受付（stage accepted）を受けた */
  accepted: boolean;
  /** 注記（kind: 'notice' の delta）を受けた */
  hadNotice: boolean;
  /** 生成本文（kind の無い delta）の最初の文字を受けた */
  answerTextStarted: boolean;
}

export type StreamOutcome =
  | { outcome: 'done' | 'error' | 'interrupted' | 'aborted' }
  | { outcome: 'unconfirmed'; errorName: string }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  | { outcome: 'http_error'; status: number; body: any };

export declare function createSseParser(): { feed(chunk: string): StreamEvent[] };
export declare const STREAM_SEARCH_SLOW_AFTER_MS: number;
export declare function initialStreamState(): StreamState;
export declare function markSearchSlow(state: StreamState): StreamState;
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
  issuedAt(id: unknown): number | null;
}
export declare function createViewTracker(makeId?: () => string, now?: () => number): ViewTracker;
export declare function recoverSavedAnswer(options: {
  clientRequestId: unknown;
  attempts: number;
  wait: () => Promise<unknown>;
  isCurrent: () => boolean;
  fetchHistory: () => Promise<unknown>;
  reload: (isAbandoned: () => boolean) => Promise<SessionLoadResult>;
  isAuthError: (err: unknown) => boolean;
  stepDeadline?: () => Promise<unknown>;
  isExpired?: () => boolean;
}): Promise<'recovered' | 'gave_up' | 'left' | 'auth'>;
export type SessionListRefreshResult = readonly string[] | 'failed' | 'auth' | 'skipped';
export declare function refreshSessionsWhileWaiting(options: {
  attempts: number;
  wait: () => Promise<unknown>;
  isCurrent: () => boolean;
  listSessionIds: () => Promise<unknown[]>;
  refresh: () => Promise<SessionListRefreshResult>;
  isAuthError: (err: unknown) => boolean;
  stepDeadline?: () => Promise<unknown>;
  /** 次の確認を始めてよいか。false なら、次の確認を始めずに finished で終える */
  shouldContinue?: () => boolean;
}): Promise<{ outcome: 'finished' | 'left' | 'auth'; refreshes: number }>;
export declare function isFinished(state: StreamState | null | undefined): boolean;
export type StreamChatMode = 'normal' | 'law';
export declare function streamStatusLabel(
  state: StreamState, elapsedSeconds?: number, mode?: StreamChatMode,
): string;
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
export declare function canStreamMode(
  mode: string, audiences: { normal: StreamingAudience; law: StreamingAudience }, isAdmin: boolean,
): boolean;
export declare function streamMessagePatch(
  state: StreamState, elapsedSeconds?: number, recovering?: boolean, mode?: StreamChatMode,
): StreamMessagePatch;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare function isStreamRouteMissing(status: number, body: any): boolean;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare function isStreamNotAllowed(status: number, body: any): boolean;

export type ClientTimingPoint = 'httpStart' | 'accepted' | 'firstAnswerText' | 'done';
export type ClientTimingOutcome = 'done' | 'interrupted' | 'unconfirmed' | 'stopped' | 'fallback' | 'error';
export interface ClientTimingRecorder {
  mark(name: ClientTimingPoint): void;
  markRendered(state: StreamState): void;
  marks(): Partial<Record<ClientTimingPoint, number>>;
}
export interface ClientTimingBody {
  clientRequestId: string;
  transport: 'stream';
  outcome: ClientTimingOutcome;
  responseType: 'pages' | 'clarify' | 'not_found' | null;
  hadNotice: boolean;
  httpStartMs: number | null;
  acceptedMs: number | null;
  firstAnswerTextMs: number | null;
  doneMs: number | null;
}
export declare function clientTimingEnabled(value: string | undefined): boolean;
export declare function createClientTimingRecorder(startedAt: number, now?: () => number): ClientTimingRecorder;
export declare function buildClientTimingBody(input: {
  clientRequestId: unknown;
  outcome: ClientTimingOutcome;
  responseType?: unknown;
  hadNotice?: unknown;
  marks?: Partial<Record<ClientTimingPoint, number>>;
}): ClientTimingBody | null;
export declare function sendClientTiming(options: {
  url: string;
  token: string;
  body: ClientTimingBody;
  fetchImpl?: typeof fetch;
}): void;

// 新しい会話の見張り（全部のチャットに共通）。hook は、ほかの道具と同じくここから取る
export * from './new-conversation-watch.mjs';
