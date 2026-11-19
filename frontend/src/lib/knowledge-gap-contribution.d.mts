export type GapIntake = { intakeKind: 'not_found' | 'feedback_bad'; originRef: string };
export type GapSharing = { domain: string; audience: string; permissionId: string };

export function sharingFromGrant(input: {
  synthetic: boolean;
  grant?: { contribution: null | GapSharing } | null;
}): GapSharing;

export function buildGapContributionBody(input: {
  intake: GapIntake;
  summary: string;
  context: string;
  sharing: GapSharing;
}): Record<string, unknown>;

export function buildGapContribution(input: {
  intake: GapIntake;
  summary: string;
  context: string;
  sharing: GapSharing;
}): Promise<Record<string, unknown> & { confirmedHash: string }>;
