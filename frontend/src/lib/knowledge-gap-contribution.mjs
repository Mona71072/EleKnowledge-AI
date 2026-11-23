// 未回答から作るカード候補（POST /knowledge/contributions）の要求を作る純粋関数。
// 本文は管理者が入力した要約・文脈だけ。質問文・messageId・会話 ID は入れない。
import { inputHash } from './common-knowledge.mjs';

const INTAKE_KINDS = new Set(['not_found', 'feedback_bad']);
const ORIGIN_REF = /^[0-9a-f]{64}$/u;
const SUMMARY_MAX = 200;
const CONTEXT_MAX = 2000;

const chars = (text) => Array.from(text).length;

/**
 * 共有の許可（domain / audience / permissionId）を決める。合成は固定値。実データは本人の有効な許可だけ。
 * @param {{ synthetic: boolean, grant?: { contribution: null | { domain: string, audience: string, permissionId: string } } }} input
 */
export function sharingFromGrant({ synthetic, grant }) {
  if (synthetic) return { domain: 'synthetic', audience: 'synthetic', permissionId: 'synthetic-sharing' };
  const contribution = grant?.contribution;
  if (!contribution?.domain || !contribution?.audience || !contribution?.permissionId) {
    throw new TypeError('この検証範囲の共有許可がありません。');
  }
  return { domain: contribution.domain, audience: contribution.audience, permissionId: contribution.permissionId };
}

/**
 * 登録の本文（confirmedHash を除く）を作る。失敗は TypeError で日本語のメッセージ。
 * @param {{ intake: { intakeKind: string, originRef: string }, summary: string, context: string, sharing: { domain: string, audience: string, permissionId: string } }} input
 */
export function buildGapContributionBody({ intake, summary, context, sharing }) {
  if (!intake || !INTAKE_KINDS.has(intake.intakeKind) || typeof intake.originRef !== 'string' || !ORIGIN_REF.test(intake.originRef)) {
    throw new TypeError('この未回答の情報を確認できないため登録できません。もう一度「ノウハウカードの候補にする」から開いてください。');
  }
  const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
  const cleanContext = typeof context === 'string' ? context.trim() : '';
  if (!cleanSummary || chars(cleanSummary) > SUMMARY_MAX) throw new TypeError(`要約を1〜${SUMMARY_MAX}字で入力してください。`);
  if (!cleanContext || chars(cleanContext) > CONTEXT_MAX) throw new TypeError(`文脈を1〜${CONTEXT_MAX}字で入力してください。`);
  if (!sharing?.domain || !sharing?.audience || !sharing?.permissionId) throw new TypeError('共有の許可を確認してください。');
  return {
    candidateType: 'request',
    originRef: { id: intake.originRef, revision: 1 },
    intakeKind: intake.intakeKind,
    summary: cleanSummary,
    context: cleanContext,
    domain: sharing.domain,
    audience: sharing.audience,
    permissionId: sharing.permissionId,
  };
}

/** 本文に確認用ハッシュを付けた最終の要求。サーバーは同じ式で一致を確かめる。 */
export async function buildGapContribution(input) {
  const body = buildGapContributionBody(input);
  return { ...body, confirmedHash: await inputHash(body) };
}
