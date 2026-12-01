import type {
  DocumentSearchMatchField,
  DocumentSearchSnippet,
  DocumentSearchSnippetSegment,
} from "./searchTypes";

const SNIPPET_MAX_CHARS = 140;
const SNIPPET_LEADING_CONTEXT_CHARS = 40;

interface MatchSpan {
  readonly end: number;
  readonly start: number;
}

// Fold a string into lowercase diacritic-stripped characters while keeping a
// 1:1 index map back into the original string so highlights align cleanly even
// when combining marks or uppercase characters are present.
function foldWithIndexMap(input: string): {
  readonly folded: string;
  readonly originalIndexByFolded: number[];
} {
  let folded = "";
  const originalIndexByFolded: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const ch = input.charAt(index);
    const decomposed = ch
      .normalize("NFD")
      .replaceAll(/\p{Mn}/gu, "")
      .toLowerCase();
    for (let j = 0; j < decomposed.length; j += 1) {
      folded += decomposed.charAt(j);
      originalIndexByFolded.push(index);
    }
  }

  return { folded, originalIndexByFolded };
}

export function foldSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replaceAll(/\p{Mn}/gu, "")
    .toLowerCase();
}

function foldTerm(term: string): string {
  return foldSearchText(term).trim();
}

function expandTrailingDiacritics(text: string, initialEnd: number): number {
  let end = initialEnd;
  while (end < text.length && /^\p{Mn}$/u.test(text.charAt(end))) {
    end += 1;
  }
  return end;
}

function collectSpansForNeedle(params: {
  readonly folded: string;
  readonly needle: string;
  readonly originalIndexByFolded: ReadonlyArray<number>;
  readonly target: MatchSpan[];
  readonly text: string;
}): void {
  const { folded, needle, originalIndexByFolded, target, text } = params;
  let searchFrom = 0;
  while (searchFrom < folded.length) {
    const matchIndex = folded.indexOf(needle, searchFrom);
    if (matchIndex === -1) {
      break;
    }
    const start = originalIndexByFolded[matchIndex] ?? 0;
    const lastOriginalIndex =
      originalIndexByFolded[matchIndex + needle.length - 1] ?? text.length - 1;
    const end = expandTrailingDiacritics(text, lastOriginalIndex + 1);
    target.push({ end, start });
    searchFrom = matchIndex + Math.max(1, needle.length);
  }
}

function mergeMatchSpans(rawSpans: MatchSpan[]): MatchSpan[] {
  rawSpans.sort((left, right) => left.start - right.start);
  const merged: MatchSpan[] = [];
  for (const span of rawSpans) {
    const previous = merged[merged.length - 1];
    if (!previous || span.start > previous.end) {
      merged.push(span);
    } else if (span.end > previous.end) {
      merged[merged.length - 1] = { end: span.end, start: previous.start };
    }
  }
  return merged;
}

function findMatchSpans(
  text: string,
  terms: ReadonlyArray<string>,
): MatchSpan[] {
  if (text.length === 0 || terms.length === 0) {
    return [];
  }

  const { folded, originalIndexByFolded } = foldWithIndexMap(text);
  const rawSpans: MatchSpan[] = [];

  for (const term of terms) {
    const needle = foldTerm(term);
    if (needle.length === 0) {
      continue;
    }
    collectSpansForNeedle({
      folded,
      needle,
      originalIndexByFolded,
      target: rawSpans,
      text,
    });
  }

  return rawSpans.length === 0 ? [] : mergeMatchSpans(rawSpans);
}

function buildSegmentsFromSpans(
  text: string,
  spans: ReadonlyArray<MatchSpan>,
): DocumentSearchSnippetSegment[] {
  if (text.length === 0) {
    return [];
  }
  if (spans.length === 0) {
    return [{ highlighted: false, text }];
  }

  const segments: DocumentSearchSnippetSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({
        highlighted: false,
        text: text.slice(cursor, span.start),
      });
    }
    if (span.end > span.start) {
      segments.push({
        highlighted: true,
        text: text.slice(span.start, span.end),
      });
    }
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ highlighted: false, text: text.slice(cursor) });
  }
  return segments;
}

export function highlightSearchText(
  text: string,
  terms: ReadonlyArray<string>,
): ReadonlyArray<DocumentSearchSnippetSegment> {
  return buildSegmentsFromSpans(text, findMatchSpans(text, terms));
}

function snapWindowStart(text: string, start: number): number {
  if (start <= 0) {
    return 0;
  }
  const spaceAfter = text.indexOf(" ", start);
  if (spaceAfter !== -1 && spaceAfter - start <= 16) {
    return spaceAfter + 1;
  }
  return start;
}

function snapWindowEnd(text: string, end: number): number {
  if (end >= text.length) {
    return text.length;
  }
  const spaceBefore = text.lastIndexOf(" ", end);
  if (spaceBefore !== -1 && end - spaceBefore <= 16) {
    return spaceBefore;
  }
  return end;
}

function buildWindowedSnippet(
  field: DocumentSearchMatchField,
  text: string,
  spans: ReadonlyArray<MatchSpan>,
): DocumentSearchSnippet {
  const firstMatch = spans[0];
  if (!firstMatch) {
    const truncated =
      text.length <= SNIPPET_MAX_CHARS
        ? text
        : `${text.slice(0, snapWindowEnd(text, SNIPPET_MAX_CHARS)).trimEnd()}…`;
    return {
      field,
      segments: [{ highlighted: false, text: truncated }],
    };
  }

  const rawStart = Math.max(
    0,
    firstMatch.start - SNIPPET_LEADING_CONTEXT_CHARS,
  );
  const windowStart =
    rawStart > 0
      ? Math.min(firstMatch.start, snapWindowStart(text, rawStart))
      : 0;
  const rawEnd = Math.min(text.length, windowStart + SNIPPET_MAX_CHARS);
  const windowEnd =
    rawEnd < text.length
      ? Math.max(firstMatch.end, snapWindowEnd(text, rawEnd))
      : text.length;

  const slice = text.slice(windowStart, windowEnd);
  const adjustedSpans: MatchSpan[] = spans.flatMap((span) => {
    const start = Math.max(windowStart, span.start) - windowStart;
    const end = Math.min(windowEnd, span.end) - windowStart;
    return end > start ? [{ end, start }] : [];
  });

  const segments = buildSegmentsFromSpans(slice, adjustedSpans);
  if (windowStart > 0) {
    segments.unshift({ highlighted: false, text: "…" });
  }
  if (windowEnd < text.length) {
    segments.push({ highlighted: false, text: "…" });
  }

  return { field, segments };
}

/**
 * Build windowed highlight segments for a single free-text field (such as
 * event notes). Returns `null` when the text is empty or when `requireMatch`
 * is true and no query term appears in `text`.
 */
export function buildWindowedSearchSegments(
  text: string,
  terms: ReadonlyArray<string>,
  options?: { readonly requireMatch?: boolean | undefined },
): ReadonlyArray<DocumentSearchSnippetSegment> | null {
  if (text.length === 0) {
    return null;
  }
  const spans = findMatchSpans(text, terms);
  if (spans.length === 0 && options?.requireMatch === true) {
    return null;
  }
  return buildWindowedSnippet("body", text, spans).segments;
}

/**
 * Pick the most informative secondary snippet (structured fields, attachment
 * names, or body text) with safe highlight spans. Returns `null` when only the
 * title has text to display and no other field has content.
 */
export function buildDocumentSearchSnippet(input: {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly structuredText: string;
  readonly terms: ReadonlyArray<string>;
}): DocumentSearchSnippet | null {
  const candidates: ReadonlyArray<{
    readonly field: Exclude<DocumentSearchMatchField, "title">;
    readonly text: string;
  }> = [
    { field: "structured", text: input.structuredText },
    { field: "attachment", text: input.attachmentText },
    { field: "body", text: input.bodyText },
  ];

  for (const candidate of candidates) {
    if (candidate.text.length === 0) {
      continue;
    }
    const spans = findMatchSpans(candidate.text, input.terms);
    if (spans.length > 0) {
      return buildWindowedSnippet(candidate.field, candidate.text, spans);
    }
  }

  // Title matched alone: provide a clean preview from the first populated field.
  for (const candidate of candidates) {
    if (candidate.text.length > 0) {
      return buildWindowedSnippet(candidate.field, candidate.text, []);
    }
  }

  return null;
}
