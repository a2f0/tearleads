import { getRustPersistenceClient } from "../../../data/shared/rustClient";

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

/**
 * Parse a user-entered search string into safe FTS5 MATCH expressions for both
 * the `unicode61` word index and the `trigram` substring index via
 * `tearleads-client` (`ClientPersistenceService.ParseHybridSearchQuery`).
 */
export function parseHybridSearchQuery(
  rawQuery: string,
): ParsedHybridSearchQuery {
  const response = getRustPersistenceClient().parseHybridSearchQuery({
    rawQuery,
  });
  return {
    highlightTerms: [...response.highlightTerms],
    isEmpty: response.isEmpty,
    shortTerms: [...response.shortTerms],
    terms: response.terms.map((term) => ({
      phrase: term.phrase,
      text: term.text,
    })),
    trigramMatchExpr: response.trigramMatchExpr ?? null,
    wordMatchExpr: response.wordMatchExpr ?? null,
  };
}
