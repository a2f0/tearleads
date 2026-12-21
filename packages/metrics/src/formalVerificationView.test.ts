import { describe, expect, test } from "bun:test";
import {
  FORMAL_VERIFICATION_SCHEMA_VERSION,
  type FormalVerificationDay,
  type FormalVerificationHistory,
} from "./formalVerification";
import {
  formalSubtitleClause,
  formalTabLabel,
  renderFormalVerificationView,
} from "./formalVerificationView";

function day(
  date: string,
  models: number,
  theorems: number,
  kani: number,
  seconds: number,
): FormalVerificationDay {
  return {
    date,
    revision: "c".repeat(40),
    tla: {
      specs: models,
      lines: models * 100,
      registeredModels: models,
      negativeControls: models * 4,
      modelCheckSeconds: seconds,
      negativeControlSeconds: Math.round(seconds / 2),
      abstractionMapRows: models * 9,
    },
    lean: {
      files: 3,
      lines: 400,
      theorems,
      lemmas: 1,
      vectorFiles: 2,
      vectorCases: 1_234,
    },
    rust: { kaniProofs: kani, boleroTargets: 7, seedFiles: 2, seedCases: 9 },
  };
}

/** A day before any formal file existed: every count is 0. */
function emptyDay(date: string): FormalVerificationDay {
  const zero = <T extends object>(counts: T): T =>
    Object.fromEntries(Object.keys(counts).map((key) => [key, 0])) as T;
  const sample = day(date, 0, 0, 0, 0);
  return {
    ...sample,
    tla: zero(sample.tla),
    lean: zero(sample.lean),
    rust: zero(sample.rust),
  };
}

function history(
  days: readonly FormalVerificationDay[],
): FormalVerificationHistory {
  return {
    schemaVersion: FORMAL_VERIFICATION_SCHEMA_VERSION,
    generatedAt: "2026-12-21T00:00:00.000Z",
    days,
  };
}

describe("renderFormalVerificationView", () => {
  const sample = history([
    emptyDay("2026-03-21"),
    day("2026-07-17", 1, 0, 0, 0),
    day("2026-11-26", 60, 49, 0, 1_200),
    day("2026-12-21", 81, 165, 23, 1_325),
  ]);

  test("renders KPI cards, both charts, and the latest inventory", () => {
    const html = renderFormalVerificationView(sample);
    expect(html.startsWith('<div class="section-formal">')).toBe(true);
    expect(html.match(/class="kpi-card"/g)).toHaveLength(4);
    expect(html).toContain("Registered TLC models");
    expect(html).toContain("81 modules · 324 negative controls");
    expect(html).toContain("166</strong>");
    expect(html).toContain("1,234 proof vector cases");
    expect(html).toContain("22 min");
    expect(html).toContain('id="formal-chart-surface"');
    expect(
      html.match(/<path d="M[^"]*" fill="none" stroke="#[0-9a-f]{6}"/g),
    ).toHaveLength(4);
    expect(html).toContain("since the first formal file (Jul 17, 2026)");
    expect(html).not.toContain("Mar 21, 2026");
    expect(html).toContain('id="formal-chart-tlc"');
    expect(html).toContain("TLC model checks");
    const inventory = html.slice(html.indexOf('id="formal-inventory"'));
    expect(inventory).toContain("Kani proof harnesses");
    expect(inventory).toContain(`commit/${"c".repeat(40)}`);
    expect(inventory.match(/<tr>/g)).toHaveLength(14);
  });

  test("hover points carry every series for their day", () => {
    const html = renderFormalVerificationView(sample);
    expect(html).toContain(
      'aria-label="Dec 21, 2026 — TLA+ models: 81, Lean theorems: 166, Kani proofs: 23, Bolero targets: 7"',
    );
  });

  test("labels the tab and subtitle from the latest day", () => {
    expect(formalTabLabel(sample)).toBe("Formal Verification (81 models)");
    expect(formalSubtitleClause(sample)).toBe(
      "formal verification (81 TLA+ models · 166 Lean theorems · 23 Kani proofs)",
    );
  });

  test("explains how to collect when no days are recorded", () => {
    const empty = history([]);
    expect(renderFormalVerificationView(empty)).toContain(
      "bun run metrics:formal",
    );
    expect(formalTabLabel(empty)).toBe("Formal Verification (0 models)");
    expect(formalSubtitleClause(empty)).toBe("");
  });
});
