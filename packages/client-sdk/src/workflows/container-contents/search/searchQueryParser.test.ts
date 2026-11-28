import { describe, expect, test } from "bun:test";
import { parseHybridSearchQuery } from "./searchQueryParser";

describe("parseHybridSearchQuery", () => {
  test("returns empty for blank or punctuation-only queries without 3-char runs", () => {
    expect(parseHybridSearchQuery("")).toMatchObject({
      highlightTerms: [],
      isEmpty: true,
      trigramMatchExpr: null,
      wordMatchExpr: null,
    });
    expect(parseHybridSearchQuery("   *  ")).toMatchObject({
      isEmpty: true,
      trigramMatchExpr: null,
      wordMatchExpr: null,
    });
    expect(parseHybridSearchQuery("!")).toMatchObject({
      isEmpty: true,
      trigramMatchExpr: null,
      wordMatchExpr: null,
    });
  });

  test("builds both word prefix and trigram expressions for standard terms", () => {
    const parsed = parseHybridSearchQuery("quarterly invoice");
    expect(parsed.isEmpty).toBe(false);
    expect(parsed.wordMatchExpr).toBe('"quarterly"* "invoice"*');
    expect(parsed.trigramMatchExpr).toBe('"quarterly" "invoice"');
    expect(parsed.shortTerms).toEqual([]);
    expect(parsed.highlightTerms).toEqual(["quarterly", "invoice"]);
  });

  test("keeps quoted phrases exact in word index and substring in trigram", () => {
    const parsed = parseHybridSearchQuery('"road trip" notes');
    expect(parsed.wordMatchExpr).toBe('"road trip" "notes"*');
    expect(parsed.trigramMatchExpr).toBe('"road trip" "notes"');
    expect(parsed.highlightTerms).toEqual(["road trip", "notes"]);
  });

  test("handles short 1-2 character tokens through word index + shortTerms", () => {
    const shortOnly = parseHybridSearchQuery("Q4");
    expect(shortOnly.isEmpty).toBe(false);
    expect(shortOnly.wordMatchExpr).toBe('"Q4"*');
    expect(shortOnly.trigramMatchExpr).toBeNull();
    expect(shortOnly.shortTerms).toEqual(["q4"]);

    const mixed = parseHybridSearchQuery("Q4 report");
    expect(mixed.wordMatchExpr).toBe('"Q4"* "report"*');
    expect(mixed.trigramMatchExpr).toBe('"report"');
    expect(mixed.shortTerms).toEqual(["q4"]);
  });

  test("quotes FTS5 operator keywords and strips wildcards safely", () => {
    const parsed = parseHybridSearchQuery("AND OR NOT NEAR foo*bar a:b");
    expect(parsed.wordMatchExpr).toBe(
      '"AND"* "OR"* "NOT"* "NEAR"* "foobar"* "a:b"*',
    );
    expect(parsed.trigramMatchExpr).toBe('"AND" "NOT" "NEAR" "foobar" "a:b"');
    expect(parsed.shortTerms).toEqual(["or"]);
  });

  test("drops pure underscore/punctuation from word query while letting trigram run", () => {
    const parsed = parseHybridSearchQuery("___");
    expect(parsed.isEmpty).toBe(false);
    expect(parsed.wordMatchExpr).toBeNull();
    expect(parsed.trigramMatchExpr).toBe('"___"');

    // Mixed word + punctuation-only token disables wordMatchExpr so AND-semantics
    // are not bypassed by matching only the word term.
    const mixed = parseHybridSearchQuery("foo ---");
    expect(mixed.isEmpty).toBe(false);
    expect(mixed.wordMatchExpr).toBeNull();
    expect(mixed.trigramMatchExpr).toBe('"foo" "---"');
  });

  test("counts diacritic-folded Unicode code points for trigram threshold", () => {
    // Two surrogate-pair emoji = 4 UTF-16 code units but only 2 code points.
    const emoji = parseHybridSearchQuery("🎉🎉 budget");
    expect(emoji.trigramMatchExpr).toBe('"budget"');
    expect(emoji.shortTerms).toEqual(["🎉🎉"]);

    // NFD "e\u0301x" = 3 UTF-16 code units but only 2 diacritic-folded code points.
    const nfd = parseHybridSearchQuery("e\u0301x budget");
    expect(nfd.trigramMatchExpr).toBe('"budget"');
    expect(nfd.shortTerms).toEqual(["e\u0301x"]);
  });
});
