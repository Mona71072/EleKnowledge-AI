export function linkCitedNames(
  markdown: string,
  targets: ReadonlyArray<{
    names: ReadonlyArray<string | undefined | null>;
    href: string | undefined | null;
    pageHref?: (page: number) => string | undefined | null;
    /** 条文（例「第百二十九条の四」）。同じ名前の資料が複数あるとき、本文の条文の表記で相手を決める */
    provision?: string | null;
  }>,
): string;
export function numberCitedNames(
  markdown: string,
  targets: ReadonlyArray<{
    names: ReadonlyArray<string | undefined | null>;
    href: string | undefined | null;
    pageHref?: (page: number) => string | undefined | null;
    /** 条文（例「第百二十九条の四」）。同じ名前の資料が複数あるとき、本文の条文の表記で相手を決める */
    provision?: string | null;
  }>,
): { markdown: string; cited: Array<{ targetIndex: number; number: number; pages: number[] }>; namesKept: number };
export function citationLinkHrefs(
  targets: ReadonlyArray<{ href: string | undefined | null; provision?: string | null }>,
): Set<string>;
export function lawCitationNames(
  documentName: string | undefined | null,
  lawTitle: string | undefined | null,
  provision: string | undefined | null,
): Array<string | undefined | null>;
export function knowhowCardAnchor(prefix: string, knowledgeId: string): string;
