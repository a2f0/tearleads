import { describe, expect, test } from "bun:test";
import type { EpochCheckpoint } from "../epochs/epochs";
import { renderCheckpointInspector } from "./checkpointInspector";

function checkpoint(
  seq: number,
  values: Record<string, number>,
  extra: Partial<EpochCheckpoint> = {},
): EpochCheckpoint {
  const id = `00${seq}-step`;
  return {
    key: `e5/${id}`,
    epoch: 5,
    id,
    seq,
    shortName: `E5·00${seq}`,
    label: `Step ${seq}`,
    kind: seq === 0 ? "baseline" : "checkpoint",
    recordedAt: "2026-12-01T00:00:00.000Z",
    revision: "a".repeat(40),
    issues: [],
    values,
    rawSnapshot: {},
    topApiRoutes: [],
    topClientQueries: [],
    ...extra,
  };
}

function paneOf(html: string, key: string): string {
  const start = html.indexOf(`data-insp-cp="${key}"`);
  const end = html.indexOf("data-insp-cp=", start + 1);
  return html.slice(start, end === -1 ? undefined : end);
}

describe("renderCheckpointInspector", () => {
  const base = checkpoint(0, {
    "plans.seqScanQueries": 4,
    "plans.sortQueries": 3,
    "plans.materializeQueries": 1,
    "inventory.sqlite.totalTables": 66,
  });
  const step = checkpoint(
    1,
    {
      "plans.seqScanQueries": 1,
      "plans.sortQueries": 6,
      "plans.materializeQueries": 1,
      "inventory.sqlite.totalTables": 68,
    },
    {
      agent: "Gemini 4 Neon",
      effort: "high",
      notes: "Closes `#12`.",
      topClientQueries: [
        { sql: 'select "id" from "documents"', count: 5, durationMs: 1.25 },
      ],
    },
  );
  const html = renderCheckpointInspector([base, step]);

  test("renders one pane per checkpoint and shows only the latest", () => {
    expect(html.match(/data-insp-cp="/g)).toHaveLength(2);
    expect(html).toContain('data-insp-cp="e5/001-step">');
    expect(html).toContain('data-insp-cp="e5/000-step" hidden>');
  });

  test("groups moved metrics by verdict and links the compared checkpoint", () => {
    const pane = paneOf(html, step.key);
    expect(pane).toContain(
      'Compared with <button type="button" class="cp-chip" data-select-cp="e5/000-step">E5·000</button>: <span class="ch-good">1 improved</span> · <span class="ch-bad">1 regressed</span> · <span>1 changed</span> · <span>1 unchanged</span>',
    );
    const order = ["Regressed · 1", "Improved · 1", "Changed · 1"].map(
      (title) => pane.indexOf(title),
    );
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(pane).toContain("Postgres generic Seq Scans");
    expect(pane).toContain('<span class="badge badge-good">-75.0%</span>');
    expect(pane).not.toContain("Postgres generic Materialize plans");
  });

  test("explains a baseline and renders attribution, notes, and SQL only where recorded", () => {
    const basePane = paneOf(html, base.key);
    expect(basePane).toContain("First measurement of Epoch 5");
    expect(basePane).toContain("No notes recorded for this checkpoint.");
    expect(basePane).not.toContain("badge-neutral");

    const stepPane = paneOf(html, step.key);
    expect(stepPane).toContain(
      '<span class="badge badge-neutral">Gemini 4 Neon (high)</span>',
    );
    expect(stepPane).toContain(
      '<p>Closes <a href="https://github.com/a2f0/tearleads/issues/12">#12</a>.</p>',
    );
    expect(stepPane).toContain('<code class="bar-name">documents</code>');
    expect(stepPane).toContain(
      '<code class="bar-sql">select id from documents</code>',
    );
  });

  test("lists wire waste and route rank shifts against the previous checkpoint", () => {
    const route = (name: string, statements: number) => ({
      route: name,
      requests: 2,
      statements,
      lockHoldStatements: 1,
    });
    const before = checkpoint(
      0,
      {},
      {
        rawSnapshot: { canaries: { echoBytes: 200, wsHints: 4 } },
        topApiRoutes: [route("POST /a", 90), route("POST /b", 50)],
      },
    );
    const after = checkpoint(
      1,
      {},
      {
        rawSnapshot: { canaries: { echoBytes: 100, wsHints: 4 } },
        topApiRoutes: [route("POST /b", 70), route("POST /c", 60)],
      },
    );
    const pane = paneOf(renderCheckpointInspector([before, after]), after.key);
    expect(pane).toContain("<h4>Wire waste</h4>");
    expect(pane).toContain('<td class="num">-50.0%</td>');
    expect(pane).toContain("70 stmts · 2 reqs · 1 lock-hold · rank ↑1");
    expect(pane).toContain("60 stmts · 2 reqs · 1 lock-hold · rank new");
    const basePane = paneOf(
      renderCheckpointInspector([before, after]),
      before.key,
    );
    expect(basePane).toContain("90 stmts · 2 reqs · 1 lock-hold<");
  });

  test("renders nothing without checkpoints", () => {
    expect(renderCheckpointInspector([])).toBe("");
  });
});
