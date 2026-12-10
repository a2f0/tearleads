const DEFAULT_MAX_FIND_MATCHES = 2000;
const DEFAULT_MAX_SELECTION_QUERY_LENGTH = 200;

export interface TextMatchRange {
  readonly end: number;
  readonly start: number;
}

export interface TextMatchResult {
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly truncated: boolean;
}

export interface TextHighlightSegment {
  readonly kind: "active-match" | "match" | "plain";
  readonly matchIndex?: number | undefined;
  readonly start: number;
  readonly text: string;
}

export const EMPTY_TEXT_MATCH_RESULT: TextMatchResult = {
  matches: [],
  truncated: false,
};

function findExactMatches(
  haystack: string,
  needle: string,
  maxMatches: number,
): TextMatchResult {
  const matches: TextMatchRange[] = [];
  let cursor = 0;
  const step = needle.length;
  while (cursor <= haystack.length - step) {
    const found = haystack.indexOf(needle, cursor);
    if (found < 0) {
      return { matches, truncated: false };
    }
    if (matches.length >= maxMatches) {
      return { matches, truncated: true };
    }
    matches.push({ end: found + step, start: found });
    cursor = found + step;
  }
  return { matches, truncated: false };
}

// Handles rare Unicode characters whose lowercasing changes UTF-16 length
// (for example Turkish dotted capital İ -> "i\u0307") so returned offsets are
// always exact slice boundaries into the original text.
function findUnicodeFoldedMatches(
  text: string,
  lowerNeedle: string,
  maxMatches: number,
): TextMatchResult {
  const lowerStarts: number[] = [];
  const lowerEnds: number[] = [];
  let lowerText = "";

  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index);
    const charLength = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    const rawChar = text.slice(index, index + charLength);
    const foldedChar = rawChar.toLowerCase();
    for (let offset = 0; offset < foldedChar.length; offset += 1) {
      lowerStarts.push(index);
      lowerEnds.push(index + charLength);
    }
    lowerText += foldedChar;
    index += charLength;
  }

  const matches: TextMatchRange[] = [];
  let cursor = 0;
  const step = lowerNeedle.length;
  while (cursor <= lowerText.length - step) {
    const found = lowerText.indexOf(lowerNeedle, cursor);
    if (found < 0) {
      return { matches, truncated: false };
    }
    const start = lowerStarts[found];
    const end = lowerEnds[found + step - 1];
    if (start === undefined || end === undefined) {
      return { matches, truncated: false };
    }
    if (matches.length >= maxMatches) {
      return { matches, truncated: true };
    }
    matches.push({ end, start });
    cursor = found + step;
  }
  return { matches, truncated: false };
}

/**
 * Find non-overlapping occurrences of `query` in `text`, capped at `maxMatches`
 * to prevent pathological DOM expansion on very large documents.
 */
export function findTextMatches(
  text: string,
  query: string,
  options: {
    readonly matchCase?: boolean | undefined;
    readonly maxMatches?: number | undefined;
  } = {},
): TextMatchResult {
  if (query.length === 0 || text.length === 0) {
    return EMPTY_TEXT_MATCH_RESULT;
  }
  const maxMatches = Math.max(
    1,
    options.maxMatches ?? DEFAULT_MAX_FIND_MATCHES,
  );
  if (options.matchCase) {
    return findExactMatches(text, query, maxMatches);
  }
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerQuery.length === 0) {
    return EMPTY_TEXT_MATCH_RESULT;
  }
  if (lowerText.length === text.length) {
    return findExactMatches(lowerText, lowerQuery, maxMatches);
  }
  return findUnicodeFoldedMatches(text, lowerQuery, maxMatches);
}

/**
 * Partition `text` into plain and matched spans for safe `<mark>` rendering.
 */
export function splitTextWithMatches(
  text: string,
  matches: ReadonlyArray<TextMatchRange>,
  activeIndex: number,
): ReadonlyArray<TextHighlightSegment> {
  if (matches.length === 0) {
    return text.length === 0 ? [] : [{ kind: "plain", start: 0, text }];
  }

  const segments: TextHighlightSegment[] = [];
  let cursor = 0;

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (!match || match.start < cursor || match.end <= match.start) {
      continue;
    }
    const safeStart = Math.min(match.start, text.length);
    const safeEnd = Math.min(match.end, text.length);
    if (safeEnd <= safeStart) {
      continue;
    }
    if (safeStart > cursor) {
      segments.push({
        kind: "plain",
        start: cursor,
        text: text.slice(cursor, safeStart),
      });
    }
    segments.push({
      kind: index === activeIndex ? "active-match" : "match",
      matchIndex: index,
      start: safeStart,
      text: text.slice(safeStart, safeEnd),
    });
    cursor = safeEnd;
  }

  if (cursor < text.length) {
    segments.push({
      kind: "plain",
      start: cursor,
      text: text.slice(cursor),
    });
  }

  return segments;
}

/**
 * Keep the user's place when document text edits while Find is open by choosing
 * the first match at or after the previous active match's start offset, or the
 * final match if every match now precedes it.
 */
export function pickPreservedMatchIndex(
  previousMatches: ReadonlyArray<TextMatchRange>,
  previousActiveIndex: number,
  nextMatches: ReadonlyArray<TextMatchRange>,
): number {
  if (nextMatches.length === 0) {
    return -1;
  }
  const previousActive =
    previousActiveIndex >= 0 ? previousMatches[previousActiveIndex] : undefined;
  if (!previousActive) {
    return 0;
  }
  const atOrAfter = nextMatches.findIndex(
    (match) => match.start >= previousActive.start,
  );
  return atOrAfter >= 0 ? atOrAfter : nextMatches.length - 1;
}

/**
 * Turn an in-document selection into an initial Find query only when it is a
 * compact single-line snippet (matches browser/editor conventions).
 */
export function extractInlineSelectionQuery(
  selectedText: string | null | undefined,
  maxLength = DEFAULT_MAX_SELECTION_QUERY_LENGTH,
): string | null {
  if (!selectedText || selectedText.length === 0) {
    return null;
  }
  if (
    selectedText.length > maxLength ||
    selectedText.includes("\n") ||
    selectedText.includes("\r")
  ) {
    return null;
  }
  return selectedText;
}
