import { describe, expect, test } from "bun:test";
import {
  buildRouteHistories,
  formatRankShift,
  rankShift,
  readWireWaste,
  renderApiHotspotTrends,
  renderWireWasteChanges,
  renderWireWastePanel,
  stepRankShift,
} from "./epochHotspots";
import type { EpochCheckpoint, TopApiRoute } from "./epochs";

function route(name: string, statements: number): TopApiRoute {
  return {
    route: name,
    requests: statements / 10,
    statements,
    lockHoldStatements: statements / 2,
  };
}

function checkpoint(
  epoch: number,
  seq: number,
  topApiRoutes: readonly TopApiRoute[],
  canaries: Record<string, unknown> = {},
): EpochCheckpoint {
  const id = `00${seq}-step`;
  return {
    key: `e${epoch}/${id}`,
    epoch,
    id,
    seq,
    shortName: `E${epoch}·00${seq}`,
    label: `Step ${seq}`,
    kind: seq === 0 ? "baseline" : "checkpoint",
    recordedAt: "2026-12-01T00:00:00.000Z",
    revision: "a".repeat(40),
    issues: [],
    values: {},
    rawSnapshot: { canaries },
    topApiRoutes,
    topClientQueries: [],
  };
}

const first = checkpoint(
  5,
  0,
  [route("POST /a", 900), route("POST /b", 500), route("GET /c", 100)],
  {
    echoBytes: 100,
    redeliveredBytes: 300,
    reDownloadedUploadBytes: 600,
    manifestCitations: 40,
    wsHints: 4,
  },
);
const middle = checkpoint(5, 1, [route("POST /b", 700), route("GET /t", 300)]);
const last = checkpoint(
  5,
  2,
  [route("POST /b", 800), route("POST /a", 400), route("GET /n", 50)],
  {
    echoBytes: 50,
    redeliveredBytes: 300,
    reDownloadedUploadBytes: 150,
    manifestCitations: 20,
    wsHints: 4,
  },
);

describe("rankShift", () => {
  test("classifies climbs, falls, entries, exits, and transient routes", () => {
    const at = (rank: number) => ({ ...route("x", 1), rank });
    expect(rankShift(at(3), at(1), true)).toEqual({ kind: "moved", by: 2 });
    expect(rankShift(at(1), at(2), true)).toEqual({ kind: "moved", by: -1 });
    expect(rankShift(at(2), at(2), true)).toEqual({ kind: "steady" });
    expect(rankShift(undefined, at(1), true)).toEqual({ kind: "new" });
    expect(rankShift(at(1), undefined, true)).toEqual({ kind: "dropped" });
    expect(rankShift(undefined, undefined, true)).toEqual({
      kind: "transient",
    });
    expect(formatRankShift({ kind: "moved", by: 2 })).toBe("↑2");
    expect(formatRankShift({ kind: "moved", by: -1 })).toBe("↓1");
  });
});

describe("buildRouteHistories", () => {
  test("tracks every top route across checkpoints, ordered by the last checkpoint", () => {
    const histories = buildRouteHistories([first, middle, last]);
    expect(histories.map((item) => item.route)).toEqual([
      "POST /b",
      "POST /a",
      "GET /n",
      "GET /t",
      "GET /c",
    ]);
    const byRoute = new Map(histories.map((item) => [item.route, item]));
    expect(byRoute.get("POST /b")?.cells.map((cell) => cell?.rank)).toEqual([
      2, 1, 1,
    ]);
    expect(byRoute.get("POST /b")?.shift).toEqual({ kind: "moved", by: 1 });
    expect(byRoute.get("POST /a")?.shift).toEqual({ kind: "moved", by: -1 });
    expect(byRoute.get("GET /n")?.shift).toEqual({ kind: "new" });
    expect(byRoute.get("GET /t")?.shift).toEqual({ kind: "transient" });
    expect(byRoute.get("GET /c")?.shift).toEqual({ kind: "dropped" });
  });

  test("treats a single-checkpoint scope as a baseline with no rank shift", () => {
    const [history] = buildRouteHistories([last]);
    expect(history?.shift).toEqual({ kind: "baseline" });
    expect(formatRankShift({ kind: "baseline" })).toBe("—");
  });

  test("compares step ranks only within one epoch", () => {
    expect(stepRankShift(middle, last, "POST /a")).toEqual({ kind: "new" });
    expect(stepRankShift(undefined, last, "POST /a")).toBeUndefined();
    const nextEpoch = checkpoint(6, 0, [route("POST /a", 1)]);
    expect(stepRankShift(last, nextEpoch, "POST /a")).toBeUndefined();
    const empty = checkpoint(5, 7, []);
    expect(stepRankShift(empty, last, "POST /a")).toBeUndefined();
    expect(stepRankShift(first, last, "GET /zzz")).toBeUndefined();
  });
});

describe("wire waste", () => {
  test("reads only finite canary fields", () => {
    const values = readWireWaste(
      checkpoint(5, 3, [], { echoBytes: 7, wsHints: "x" }),
    );
    expect([...values.entries()]).toEqual([["echoBytes", 7]]);
    expect(readWireWaste(middle).size).toBe(0);
  });

  test("renders a row per checkpoint that recorded wire waste, with stacked bytes", () => {
    const html = renderWireWastePanel([first, middle, last]);
    expect(html.match(/<tr><th scope="row">/g)).toHaveLength(2);
    expect(html).toContain('data-select-cp="e5/000-step"');
    expect(html).toContain("width:60.00%;background:var(--warn)");
    expect(html).toContain("width:15.00%;background:var(--warn)");
    expect(html).toContain(
      'aria-label="E5·000 — redundant bytes 1.0 KB (Echoed bytes: 100 B, Redelivered bytes: 300 B, Re-downloaded uploads: 600 B)"',
    );
    expect(renderWireWastePanel([middle])).toBe("");
    const countsOnly = renderWireWastePanel([
      checkpoint(5, 8, [], { manifestCitations: 3 }),
    ]);
    expect(countsOnly).toContain(
      '<td class="ww-bar" style="min-width:140px">—</td>',
    );
  });

  test("lists inspector changes against the previous checkpoint of the epoch", () => {
    const html = renderWireWasteChanges(first, last);
    expect(html).toContain("<h4>Wire waste</h4>");
    expect(html).toContain("-50.0%");
    expect(html).toContain("-75.0%");
    expect(renderWireWasteChanges(first, middle)).toBe("");
  });

  test("compares inspector fields only across matching canary sets", () => {
    const fromZero = checkpoint(5, 4, [], { echoBytes: 0, wsHints: 4 });
    const grown = checkpoint(5, 5, [], { echoBytes: 10, wsHints: 4 });
    expect(renderWireWasteChanges(fromZero, grown)).toContain("+100.0%");
    const otherSet = checkpoint(5, 6, [], {
      canaryCount: 8,
      echoBytes: 5,
      wsHints: 4,
    });
    const changes = renderWireWasteChanges(grown, otherSet);
    expect(changes).not.toContain("%");
    expect(changes).toContain('<td class="num">—</td>');
  });
});

describe("renderApiHotspotTrends", () => {
  test("renders statements per checkpoint with last requests, lock-hold, and shift", () => {
    const html = renderApiHotspotTrends([first, middle, last]);
    expect(html).toContain("Top API DB hotspots over time");
    expect(html).toContain(
      'title="E5·002 — POST /b: 800 stmts · 80 reqs · 400 lock-hold · rank 1"',
    );
    expect(html).toContain('<td class="num">dropped</td>');
    expect(renderApiHotspotTrends([checkpoint(5, 9, [])])).toBe("");
  });
});
