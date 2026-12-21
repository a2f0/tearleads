import { describe, expect, test } from "bun:test";
import type { CodebaseDaySnapshot, SplitCounts } from "./codebaseLines";
import {
  buildLanguageMix,
  renderLanguageMixSvg,
  renderLanguagesOverTime,
} from "./languageMix";

const EMPTY_STATS = { files: 0, blank: 0, comment: 0, code: 0 };

function day(
  date: string,
  languages: Record<string, SplitCounts>,
): CodebaseDaySnapshot {
  return {
    date,
    revision: date,
    source: EMPTY_STATS,
    test: EMPTY_STATS,
    modules: {},
    languages,
  };
}

const days = [
  day("2026-01-01", {
    TypeScript: [1, 50, 1, 10],
    TSX: [1, 20, 1, 20],
    Rust: [1, 100, 0, 0],
    Markdown: [3, 0, 0, 0],
  }),
  day("2026-01-02", {
    TypeScript: [1, 60, 1, 20],
    Rust: [1, 100, 0, 0],
    SQL: [1, 10, 0, 0],
    YAML: [1, 7, 0, 3],
  }),
];

describe("buildLanguageMix", () => {
  test("folds TSX into TypeScript and the long tail into Other", () => {
    const mix = buildLanguageMix(days);
    expect(mix.dates).toEqual(["2026-01-01", "2026-01-02"]);
    expect(mix.totals).toEqual([200, 200]);
    expect(mix.series.map((item) => item.name)).toEqual([
      "TypeScript",
      "Rust",
      "SQL",
      "Other",
    ]);
    const typescript = mix.series[0];
    expect(typescript?.lines).toEqual([100, 80]);
    expect(typescript?.shares).toEqual([50, 40]);
    expect(mix.series[3]?.lines).toEqual([0, 10]);
  });

  test("reports highlighted languages with no code on any day", () => {
    expect(buildLanguageMix(days).undetected).toEqual([
      "TLA+",
      "Lean",
      "Shell",
    ]);
  });

  test("shares stack to 100% on every day with code and stay 0 on empty days", () => {
    const mix = buildLanguageMix([...days, day("2026-01-03", {})]);
    for (const index of [0, 1]) {
      const sum = mix.series.reduce(
        (total, item) => total + (item.shares[index] ?? 0),
        0,
      );
      expect(sum).toBeCloseTo(100, 6);
    }
    expect(mix.series.every((item) => item.shares[2] === 0)).toBe(true);
  });
});

describe("renderLanguagesOverTime", () => {
  test("draws one band per series with a tooltip point per sampled day", () => {
    const svg = renderLanguageMixSvg(buildLanguageMix(days));
    expect(svg.match(/data-language="/g)).toHaveLength(4);
    expect(svg.match(/class="pt"/g)).toHaveLength(2);
    expect(svg).toContain("TypeScript 40.0% (80)");
  });

  test("names undetected languages and compares shares in a table", () => {
    const html = renderLanguagesOverTime(days);
    expect(html).toContain('id="cb-languages-over-time"');
    expect(html).toContain("No lines recorded for TLA+, Lean, Shell.");
    expect(html).toContain("<code>tokei</code> has no TLA+ definition");
    expect(html).toContain('id="cb-language-shares"');
    expect(html).toContain("-10.0 pts");
    expect(html).toContain("0.0 pts");
    expect(html).not.toContain("-0.0 pts");
  });

  test("renders nothing without code lines", () => {
    expect(renderLanguagesOverTime([])).toBe("");
    expect(renderLanguageMixSvg(buildLanguageMix([]))).toBe("");
    expect(renderLanguageMixSvg(buildLanguageMix(days.slice(0, 1)))).toBe("");
    const empty = [day("2026-01-01", {}), day("2026-01-02", {})];
    expect(renderLanguageMixSvg(buildLanguageMix(empty))).toBe("");
  });
});
