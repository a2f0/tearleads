import { describe, expect, test } from "bun:test";
import { renderCleanupPasses } from "./cleanupPassesView";
import type { CleanupPass, CodeTotals } from "./codebaseLines";

function totals(source: number, test: number, files: number): CodeTotals {
  return {
    source: { files, blank: 0, comment: 0, code: source },
    test: { files: 0, blank: 0, comment: 0, code: test },
  };
}

const deslop: CleanupPass = {
  kind: "deslop",
  pr: 12,
  date: "2026-12-01",
  revision: "ccc333",
  parent: "bbb222",
  subject: "refactor(app): deslop <helpers> (#12)",
  before: totals(1_500, 400, 30),
  after: totals(1_250, 420, 28),
  agent: "Gemini 4 Neon",
  effort: "high",
};

const greenfield: CleanupPass = {
  kind: "greenfield",
  pr: 10,
  date: "2026-11-30",
  revision: "aaa111",
  parent: "000000",
  subject: "cleanup: drop greenfield shims (#10)",
  before: totals(2_000, 500, 40),
  after: totals(2_000, 500, 40),
};

describe("renderCleanupPasses", () => {
  test("lists passes newest-first with per-kind net change and escaped titles", () => {
    const html = renderCleanupPasses([greenfield, deslop]);
    expect(html.indexOf("/pull/12")).toBeLessThan(html.indexOf("/pull/10"));
    expect(html).toContain(
      "De-slop: 1 pass, −230 code lines · Greenfield: 1 pass, 0 code lines",
    );
    expect(html).toContain("refactor(app): deslop &lt;helpers&gt;</td>");
    expect(html).toContain("<td>Gemini 4 Neon (high)</td>");
    expect(html).toContain("<td>—</td>");
    expect(html).toContain('<span class="badge badge-good">−250</span>');
    expect(html).toContain('<span class="badge badge-bad">+20</span>');
    expect(html).toContain('<span class="badge badge-good">−2</span>');
    expect(html).toContain('<td class="num">1,670</td>');
  });

  test("renders an empty state before any pass is recorded", () => {
    expect(renderCleanupPasses([])).toContain(
      "No cleanup passes recorded yet.",
    );
  });
});
