export type KnowledgeGapRequest =
  | { kind: 'senpai'; senpaiTurnId: string }
  | { kind: 'official_kb'; intakeKind?: 'not_found' | 'feedback_bad'; originRef?: string };

/** SHA-256 hex of the assistant message id; null when the id is missing. Never the raw id. */
export function gapOriginRef(messageId: unknown): Promise<string | null>;

/** Store one explicit, browser-local handoff marker. */
export function storeKnowledgeGapRequest(
  request: KnowledgeGapRequest | { senpaiTurnId: string } | { kind: 'official_kb'; intakeKind: 'not_found' | 'feedback_bad'; originRef: string },
  storage?: Pick<Storage, 'setItem'> | null,
): boolean;

/** Read and remove the one pending handoff marker, if valid. */
export function consumeKnowledgeGapRequest(
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null,
): KnowledgeGapRequest | null;

/** Store a bounded research query for one-time consumption in this tab. */
export function storeResearchQuery(query: string, storage?: Pick<Storage, 'setItem'> | null): boolean;

/** Read and remove the one-time research query, if valid. */
export function consumeResearchQuery(
  storage?: Pick<Storage, 'getItem' | 'removeItem'> | null,
): string | null;
