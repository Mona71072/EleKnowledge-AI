const STORAGE_KEY = 'knowledge-gap-request';
const RESEARCH_QUERY_KEY = 'knowledge-research-query';
const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ORIGIN_REF = /^[0-9a-f]{64}$/u;
const INTAKE_KINDS = new Set(['not_found', 'feedback_bad']);

/**
 * 未回答の回答（messageId）から候補の originRef を作る。生の messageId は返さず、SHA-256 の 16 進だけを返す。
 * 空や文字列以外は null。
 * @param {unknown} messageId
 * @returns {Promise<string | null>}
 */
export async function gapOriginRef(messageId) {
  if (typeof messageId !== 'string' || !messageId.trim() || !globalThis.crypto?.subtle) return null;
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(messageId));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function browserStorage() {
  try {
    return globalThis.window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Save one explicit, browser-local handoff marker. No question or account data is retained.
 * The official KB handoff may carry only the intake kind and the SHA-256 origin of the answer.
 */
export function storeKnowledgeGapRequest({ kind = 'senpai', senpaiTurnId, intakeKind, originRef } = {}, storage = browserStorage()) {
  if (!storage) return false;
  let value;
  if (kind === 'official_kb' && intakeKind === undefined && originRef === undefined) value = { version: 1, kind };
  else if (kind === 'official_kb' && INTAKE_KINDS.has(intakeKind) && typeof originRef === 'string' && ORIGIN_REF.test(originRef)) {
    value = { version: 1, kind, intakeKind, originRef };
  } else if (kind === 'official_kb') return false;
  else if (kind === 'senpai' && typeof senpaiTurnId === 'string' && TURN_ID.test(senpaiTurnId)) {
    value = { version: 1, kind, senpaiTurnId };
  } else return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Read and remove the single pending handoff marker. Invalid or stale-shaped values are discarded. */
export function consumeKnowledgeGapRequest(storage = browserStorage()) {
  if (!storage) return null;
  let raw;
  try {
    raw = storage.getItem(STORAGE_KEY);
    storage.removeItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return null;
    const keys = Object.keys(value).length;
    if (value.kind === 'official_kb' && keys === 2) return { kind: 'official_kb' };
    if (value.kind === 'official_kb' && keys === 4 && INTAKE_KINDS.has(value.intakeKind)
      && typeof value.originRef === 'string' && ORIGIN_REF.test(value.originRef)) {
      return { kind: 'official_kb', intakeKind: value.intakeKind, originRef: value.originRef };
    }
    if (keys !== 3 || value.kind !== 'senpai'
      || typeof value.senpaiTurnId !== 'string' || !TURN_ID.test(value.senpaiTurnId)) return null;
    return { kind: 'senpai', senpaiTurnId: value.senpaiTurnId };
  } catch {
    return null;
  }
}

/** Save a one-time research query in this tab only; never encode it in the destination URL. */
export function storeResearchQuery(query, storage = browserStorage()) {
  if (!storage || typeof query !== 'string' || !query.trim() || Array.from(query).length > 2000) return false;
  try {
    storage.setItem(RESEARCH_QUERY_KEY, JSON.stringify({ version: 1, query }));
    return true;
  } catch {
    return false;
  }
}

/** Read and remove the one-time research query. */
export function consumeResearchQuery(storage = browserStorage()) {
  if (!storage) return null;
  let raw;
  try {
    raw = storage.getItem(RESEARCH_QUERY_KEY);
    storage.removeItem(RESEARCH_QUERY_KEY);
  } catch {
    return null;
  }
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== 2 || value.version !== 1
      || typeof value.query !== 'string' || !value.query.trim() || Array.from(value.query).length > 2000) return null;
    return value.query;
  } catch {
    return null;
  }
}
