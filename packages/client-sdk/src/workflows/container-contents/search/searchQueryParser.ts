import { foldSearchText } from "./searchSnippets";

const MAX_SEARCH_TERMS = 16;
const MIN_TRIGRAM_TERM_LENGTH = 3;

export interface ParsedSearchTerm {
  readonly phrase: boolean;
  readonly text: string;
}

export interface ParsedHybridSearchQuery {
  readonly highlightTerms: ReadonlyArray<string>;
  readonly isEmpty: boolean;
  readonly shortTerms: ReadonlyArray<string>;
  readonly terms: ReadonlyArray<ParsedSearchTerm>;
  readonly trigramMatchExpr: string | null;
  readonly wordMatchExpr: string | null;
}

function escapeFtsDoubleQuoted(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function skipWhitespace(value: string, startIndex: number): number {
  let index = startIndex;
  while (index < value.length && /\s/u.test(value.charAt(index))) {
    index += 1;
  }
  return index;
}

function readNextSearchTerm(
  trimmed: string,
  startIndex: number,
): { readonly nextIndex: number; readonly term: ParsedSearchTerm | null } {
  if (trimmed.charAt(startIndex) === '"') {
    const contentStart = startIndex + 1;
    const closeIndex = trimmed.indexOf('"', contentStart);
    const rawPhrase =
      closeIndex === -1
        ? trimmed.slice(contentStart)
        : trimmed.slice(contentStart, closeIndex);
    const nextIndex = closeIndex === -1 ? trimmed.length : closeIndex + 1;
    const normalized = rawPhrase.replaceAll(/\s+/gu, " ").trim();
    return {
      nextIndex,
      term: normalized.length > 0 ? { phrase: true, text: normalized } : null,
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
  const token = trimmed.slice(startIndex, end).trim();
  return {
    nextIndex: end,
    term: token.length > 0 ? { phrase: false, text: token } : null,
  };
}

function tokenizeUserSearchQuery(rawQuery: string): ParsedSearchTerm[] {
  const terms: ParsedSearchTerm[] = [];
  const trimmed = rawQuery.trim();
  let index = 0;

  while (index < trimmed.length && terms.length < MAX_SEARCH_TERMS) {
    index = skipWhitespace(trimmed, index);
    if (index >= trimmed.length) {
      break;
    }
    const { nextIndex, term } = readNextSearchTerm(trimmed, index);
    index = nextIndex;
    if (term) {
      terms.push(term);
    }
  }

  return terms;
}

// Strip edge FTS5 wildcard/operator punctuation from unquoted tokens while
// preserving interior punctuation (like hyphens in serial numbers or emails)
// because quoting the token passes it safely to SQLite's unicode61 tokenizer.
function sanitizeWordToken(term: ParsedSearchTerm): string {
  const cleaned = term.text
    .replaceAll(/\p{Cc}+/gu, " ")
    .replaceAll("*", "")
    .trim();
  // Drop pure punctuation tokens that unicode61 tokenizes to nothing, which
  // would otherwise fail to match in the word index.
  if (!/[\p{L}\p{N}]/u.test(cleaned)) {
    return "";
  }
  return cleaned;
}

function sanitizeTrigramToken(term: ParsedSearchTerm): string {
  return term.text
    .replaceAll(/\p{Cc}+/gu, " ")
    .replaceAll("*", "")
    .trim();
}

interface QueryBuckets {
  hasUnrepresentableWordTerm: boolean;
  readonly highlightTerms: string[];
  readonly seenHighlight: Set<string>;
  readonly shortTerms: string[];
  readonly trigramParts: string[];
  readonly wordParts: string[];
}

function appendTermToBuckets(
  term: ParsedSearchTerm,
  buckets: QueryBuckets,
): void {
  const wordText = sanitizeWordToken(term);
  const trigramText = sanitizeTrigramToken(term);
  if (wordText.length > 0) {
    const quoted = escapeFtsDoubleQuoted(wordText);
    buckets.wordParts.push(term.phrase ? quoted : `${quoted}*`);
  } else if (trigramText.length > 0) {
    // A punctuation-only token cannot be represented in unicode61; disable the
    // word branch so AND-semantics stay intact via trigram + shortTerms.
    buckets.hasUnrepresentableWordTerm = true;
  }

  const foldedTrigramCodePoints = Array.from(
    foldSearchText(trigramText),
  ).length;
  if (foldedTrigramCodePoints >= MIN_TRIGRAM_TERM_LENGTH) {
    buckets.trigramParts.push(escapeFtsDoubleQuoted(trigramText));
  } else if (trigramText.length > 0) {
    buckets.shortTerms.push(trigramText.toLowerCase());
  }

  const highlightText = wordText || trigramText;
  const highlightKey = highlightText.toLowerCase();
  if (highlightKey.length > 0 && !buckets.seenHighlight.has(highlightKey)) {
    buckets.seenHighlight.add(highlightKey);
    buckets.highlightTerms.push(highlightText);
  }
}

/**
 * Parse a user-entered search string into safe FTS5 MATCH expressions for both
 * the `unicode61` word index and the `trigram` substring index.
 *
 * Never passes unquoted user operators (`AND`, `OR`, `NOT`, `NEAR`, `:`, `-`,
 * `^`) through to FTS5 syntax, preventing parser errors on arbitrary input.
 */
export function parseHybridSearchQuery(
  rawQuery: string,
): ParsedHybridSearchQuery {
  const terms = tokenizeUserSearchQuery(rawQuery);
  if (terms.length === 0) {
    return {
      highlightTerms: [],
      isEmpty: true,
      shortTerms: [],
      terms: [],
      trigramMatchExpr: null,
      wordMatchExpr: null,
    };
  }

  const buckets: QueryBuckets = {
    hasUnrepresentableWordTerm: false,
    highlightTerms: [],
    seenHighlight: new Set<string>(),
    shortTerms: [],
    trigramParts: [],
    wordParts: [],
  };

  for (const term of terms) {
    appendTermToBuckets(term, buckets);
  }

  const wordMatchExpr =
    !buckets.hasUnrepresentableWordTerm && buckets.wordParts.length > 0
      ? buckets.wordParts.join(" ")
      : null;
  const trigramMatchExpr =
    buckets.trigramParts.length > 0 ? buckets.trigramParts.join(" ") : null;

  return {
    highlightTerms: buckets.highlightTerms,
    isEmpty: wordMatchExpr === null && trigramMatchExpr === null,
    shortTerms: buckets.shortTerms,
    terms,
    trigramMatchExpr,
    wordMatchExpr,
  };
}
