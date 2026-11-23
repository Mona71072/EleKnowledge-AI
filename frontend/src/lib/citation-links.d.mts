export function linkCitedNames(
  markdown: string,
  targets: ReadonlyArray<{
    names: ReadonlyArray<string | undefined | null>;
    href: string | undefined | null;
    pageHref?: (page: number) => string | undefined | null;
  }>,
): string;
export function numberCitedNames(
  markdown: string,
  targets: ReadonlyArray<{
    names: ReadonlyArray<string | undefined | null>;
    href: string | undefined | null;
    pageHref?: (page: number) => string | undefined | null;
  }>,
): { markdown: string; cited: Array<{ targetIndex: number; number: number; pages: number[] }>; namesKept: number };
export function knowhowCardAnchor(prefix: string, knowledgeId: string): string;
