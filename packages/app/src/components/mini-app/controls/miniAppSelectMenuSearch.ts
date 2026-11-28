const MAX_SEARCH_TERMS = 16;
const WORD_SPLIT_PATTERN = /[\s/_-]+/u;

export interface SelectMenuHighlightSegment {
  readonly highlighted: boolean;
  readonly text: string;
}

export interface SearchableSelectMenuOption {
  readonly label: string;
  readonly secondaryLabel?: string | undefined;
}

export interface FilteredSelectMenuOptions<
  TOption extends SearchableSelectMenuOption,
> {
  readonly options: ReadonlyArray<TOption>;
  readonly terms: ReadonlyArray<string>;
}

interface MatchSpan {
  readonly end: number;
  readonly start: number;
}

function foldSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replaceAll(/\p{Mn}/gu, "")
    .toLowerCase();
}

function skipWhitespace(value: string, startIndex: number): number {
  let index = startIndex;
  while (index < value.length && /\s/u.test(value.charAt(index))) {
    index += 1;
  }
  return index;
}

function readNextTerm(
  trimmed: string,
  startIndex: number,
): { readonly nextIndex: number; readonly term: string } {
  if (trimmed.charAt(startIndex) === '"') {
    const contentStart = startIndex + 1;
    const closeIndex = trimmed.indexOf('"', contentStart);
    const rawPhrase =
      closeIndex === -1
        ? trimmed.slice(contentStart)
        : trimmed.slice(contentStart, closeIndex);
    const nextIndex = closeIndex === -1 ? trimmed.length : closeIndex + 1;
    return {
      nextIndex,
      term: rawPhrase.replaceAll(/\s+/gu, " ").trim(),
    };
  }

  let end = startIndex;
  while (
    end < trimmed.length &&
    !/\s/u.test(trimmed.charAt(end)) &&
    trimmed.charAt(end) !== '"'
  ) {
    end += 1;
  }
  return { nextIndex: end, term: trimmed.slice(startIndex, end).trim() };
}

/**
 * Parse a typeahead filter string into deduplicated, diacritic- and
 * case-folded terms using the same whitespace / quoted-phrase rules as Search.
 */
export function parseSelectMenuSearchTerms(
  rawQuery: string,
): ReadonlyArray<string> {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const terms: string[] = [];
  const seen = new Set<string>();
  let index = 0;

  while (index < trimmed.length && terms.length < MAX_SEARCH_TERMS) {
    index = skipWhitespace(trimmed, index);
    if (index >= trimmed.length) {
      break;
    }
    const { nextIndex, term } = readNextTerm(trimmed, index);
    index = nextIndex;
    const folded = foldSearchText(term).trim();
    if (folded.length > 0 && !seen.has(folded)) {
      seen.add(folded);
      terms.push(folded);
    }
  }

  return terms;
}

function scoreOptionMatch(params: {
  readonly foldedLabel: string;
  readonly foldedQuery: string;
  readonly foldedSecondary: string;
  readonly terms: ReadonlyArray<string>;
}): number | null {
  const { foldedLabel, foldedQuery, foldedSecondary, terms } = params;
  const combined =
    foldedSecondary.length > 0
      ? `${foldedLabel} ${foldedSecondary}`
      : foldedLabel;

  if (!terms.every((term) => combined.includes(term))) {
    return null;
  }
  if (foldedLabel === foldedQuery) {
    return 0;
  }
  if (foldedLabel.startsWith(foldedQuery)) {
    return 1;
  }

  const labelWords = foldedLabel
    .split(WORD_SPLIT_PATTERN)
    .filter((word) => word.length > 0);
  if (terms.every((term) => labelWords.some((word) => word.startsWith(term)))) {
    return 2;
  }
  if (terms.every((term) => foldedLabel.includes(term))) {
    return 3;
  }
  return 4;
}

/**
 * Filter and rank select-menu options against a dynamic typeahead query,
 * matching every term across label and secondary path while ranking direct
 * label prefix/word matches ahead of mid-word and parent-path matches.
 */
export function filterSelectMenuOptions<
  TOption extends SearchableSelectMenuOption,
>(
  options: ReadonlyArray<TOption>,
  rawQuery: string,
): FilteredSelectMenuOptions<TOption> {
  const terms = parseSelectMenuSearchTerms(rawQuery);
  if (terms.length === 0) {
    return { options, terms: [] };
  }

  const foldedQuery = foldSearchText(rawQuery.trim());
  const ranked: Array<{
    readonly index: number;
    readonly option: TOption;
    readonly rank: number;
  }> = [];

  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (!option) {
      continue;
    }
    const rank = scoreOptionMatch({
      foldedLabel: foldSearchText(option.label),
      foldedQuery,
      foldedSecondary: option.secondaryLabel
        ? foldSearchText(option.secondaryLabel)
        : "",
      terms,
    });
    if (rank !== null) {
      ranked.push({ index, option, rank });
    }
  }

  ranked.sort(
    (left, right) => left.rank - right.rank || left.index - right.index,
  );
  return {
    options: ranked.map((entry) => entry.option),
    terms,
  };
}

function foldWithIndexMap(input: string): {
  readonly folded: string;
  readonly originalIndexByFolded: number[];
} {
  let folded = "";
  const originalIndexByFolded: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const decomposed = foldSearchText(input.charAt(index));
    for (let offset = 0; offset < decomposed.length; offset += 1) {
      folded += decomposed.charAt(offset);
      originalIndexByFolded.push(index);
    }
  }

  return { folded, originalIndexByFolded };
}

function expandTrailingDiacritics(text: string, initialEnd: number): number {
  let end = initialEnd;
  while (end < text.length && /^\p{Mn}$/u.test(text.charAt(end))) {
    end += 1;
  }
  return end;
}

function collectSpansForTerm(params: {
  readonly folded: string;
  readonly originalIndexByFolded: ReadonlyArray<number>;
  readonly target: MatchSpan[];
  readonly term: string;
  readonly text: string;
}): void {
  const { folded, originalIndexByFolded, target, term, text } = params;
  let searchFrom = 0;
  while (searchFrom < folded.length) {
    const matchIndex = folded.indexOf(term, searchFrom);
    if (matchIndex === -1) {
      break;
    }
    const start = originalIndexByFolded[matchIndex] ?? 0;
    const lastOriginal =
      originalIndexByFolded[matchIndex + term.length - 1] ?? text.length - 1;
    target.push({
      end: expandTrailingDiacritics(text, lastOriginal + 1),
      start,
    });
    searchFrom = matchIndex + Math.max(1, term.length);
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

/**
 * Split option text into plain and highlighted segments for safe `<mark>`
 * rendering without injecting HTML.
 */
export function highlightSelectMenuText(
  text: string,
  terms: ReadonlyArray<string>,
): ReadonlyArray<SelectMenuHighlightSegment> {
  if (text.length === 0) {
    return [];
  }
  if (terms.length === 0) {
    return [{ highlighted: false, text }];
  }

  const { folded, originalIndexByFolded } = foldWithIndexMap(text);
  const rawSpans: MatchSpan[] = [];
  for (const term of terms) {
    if (term.length > 0) {
      collectSpansForTerm({
        folded,
        originalIndexByFolded,
        target: rawSpans,
        term,
        text,
      });
    }
  }

  if (rawSpans.length === 0) {
    return [{ highlighted: false, text }];
  }

  const segments: SelectMenuHighlightSegment[] = [];
  let cursor = 0;
  for (const span of mergeMatchSpans(rawSpans)) {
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
