export const DOCUMENT_FIND_LABELS = {
  barAriaLabel: "Find in document",
  closeAction: "Close find",
  inputAriaLabel: "Find text",
  inputPlaceholder: "Find…",
  matchCaseAction: "Match case",
  matchCaseButtonText: "Aa",
  nextAction: "Next match",
  noMatches: "No matches",
  previousAction: "Previous match",
  toolbarAction: "Find",
} as const;

export function formatDocumentFindMatchCount(params: {
  readonly activeIndex: number;
  readonly matchCount: number;
  readonly query: string;
  readonly truncated?: boolean | undefined;
}): string {
  if (params.query.length === 0) {
    return "";
  }
  if (params.matchCount <= 0) {
    return DOCUMENT_FIND_LABELS.noMatches;
  }
  const current = Math.min(
    Math.max(params.activeIndex + 1, 1),
    params.matchCount,
  );
  return `${current} of ${params.matchCount}${params.truncated ? "+" : ""}`;
}
