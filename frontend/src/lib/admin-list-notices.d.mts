export const INCOMPLETE_LEAD: string;
export function incompleteDetails(
  responses: Array<{ incomplete?: boolean; note?: string | null } | null | undefined>,
): string[];
export function showWishesEmptyMessage(state: {
  count: number;
  incomplete?: boolean;
  error?: string | null;
}): boolean;
