import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API_SURFACE_SCHEMA_VERSION,
  type ApiSurfaceDay,
  formatApiSurfaceHistory,
  loadApiSurfaceHistory,
  parseApiSurfaceHistory,
  resolveApiSurfaceDays,
} from "./apiSurface";
import { renderApiSurfaceView } from "./apiSurfaceView";

const apiSurfacePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "data",
  "apiSurface.json",
);

function day(
  date: string,
  endpoints: number,
  added: readonly string[] = [],
  removed: readonly string[] = [],
): ApiSurfaceDay {
  return { date, revision: `rev-${date}`, endpoints, added, removed };
}

const DAYS = [
  day("2026-03-21", 0),
  day("2026-03-23", 2, ["GET /", "POST /auth/challenge"]),
  day("2026-03-24", 2),
  day(
    "2026-04-30",
    3,
    ["POST /auth/verify", "GET /documents/{documentId}"],
    ["GET /"],
  ),
];

function history(days: readonly unknown[]): string {
  return JSON.stringify({
    schemaVersion: API_SURFACE_SCHEMA_VERSION,
    generatedAt: "2026-12-02T00:00:00.000Z",
    days,
  });
}

describe("apiSurface", () => {
  test("replays each day's changes into its endpoint list", () => {
    const resolved = resolveApiSurfaceDays(DAYS);
    expect(resolved.map((entry) => entry.endpointList)).toEqual([
      [],
      ["GET /", "POST /auth/challenge"],
      ["GET /", "POST /auth/challenge"],
      [
        "POST /auth/challenge",
        "POST /auth/verify",
        "GET /documents/{documentId}",
      ],
    ]);
  });

  test("round-trips through the one-line-per-day format, omitting empty changes", () => {
    const text = formatApiSurfaceHistory({
      schemaVersion: API_SURFACE_SCHEMA_VERSION,
      generatedAt: "2026-12-02T00:00:00.000Z",
      days: DAYS,
    });
    expect(text).toContain(
      '    {"date":"2026-03-24","revision":"rev-2026-03-24","endpoints":2},\n',
    );
    expect(parseApiSurfaceHistory(text).days).toEqual(DAYS);
  });

  test("rejects changes that do not replay to the recorded counts", () => {
    const cases: readonly [readonly unknown[], string][] = [
      [
        [day("2026-03-21", 1, ["GET /"]), day("2026-03-22", 2, ["GET /"])],
        "adds GET /, already present",
      ],
      [
        [day("2026-03-21", 0, [], ["GET /"])],
        "removes GET /, which is not present",
      ],
      [
        [
          day("2026-03-21", 1, ["GET /"]),
          day("2026-03-22", 1, ["GET /"], ["GET /"]),
        ],
        "both adds and removes GET /",
      ],
      [
        [day("2026-03-21", 2, ["GET /"])],
        "records 2 endpoints but its changes replay to 1",
      ],
      [[day("2026-03-22", 0), day("2026-03-21", 0)], "ascending unique dates"],
      [
        [day("2026-03-21", 2, ["POST /a", "GET /a"])],
        "sorted, unique endpoints",
      ],
      [
        [day("2026-03-21", 1, ["FETCH /a"])],
        'Expected "METHOD /path" endpoint',
      ],
      [[{ ...day("2026-3-21", 0) }], "Invalid ISO date"],
    ];
    for (const [days, message] of cases) {
      expect(() => parseApiSurfaceHistory(history(days))).toThrow(message);
    }
    expect(() =>
      parseApiSurfaceHistory(JSON.stringify({ schemaVersion: 2, days: [] })),
    ).toThrow("Unsupported API surface schemaVersion: 2");
  });

  test("the recorded history replays cleanly over ascending commit days", async () => {
    const recorded = await loadApiSurfaceHistory(apiSurfacePath);
    const resolved = resolveApiSurfaceDays(recorded.days);
    const latest = resolved.at(-1);
    expect(latest?.endpoints).toBeGreaterThan(0);
    expect(latest?.endpointList).toContain("GET /");
  });

  test("renders KPIs, the trend chart, area bars, and the newest change first", () => {
    const html = renderApiSurfaceView({
      schemaVersion: API_SURFACE_SCHEMA_VERSION,
      generatedAt: "2026-12-02T00:00:00.000Z",
      days: DAYS,
    });
    expect(html).toContain('id="api-chart-endpoints"');
    expect(html).toContain("All endpoints");
    expect(html).toContain("GET endpoints");
    expect(html).toContain('<code class="bar-name">/auth</code>');
    const authArea = html.slice(
      html.indexOf('<details class="area-row">'),
      html.indexOf("</details>") + "</details>".length,
    );
    expect(authArea).toContain('aria-label="/auth — 2 endpoints (POST 2)"');
    // <summary> admits only phrasing content.
    expect(
      authArea.slice(
        authArea.indexOf("<summary"),
        authArea.indexOf("</summary>"),
      ),
    ).not.toContain("<div");
    expect(authArea).toContain(
      '<ul class="area-endpoints"><li><code class="area-method">POST</code><code class="area-path">/auth/challenge</code></li><li><code class="area-method">POST</code><code class="area-path">/auth/verify</code></li></ul>',
    );
    expect(authArea).not.toContain("/documents");
    expect(html).toContain("(2 days)");
    const newest = html.indexOf("GET /documents/{documentId}");
    const oldest = html.indexOf("<code>GET /</code>");
    expect(newest).toBeGreaterThan(-1);
    expect(oldest).toBeGreaterThan(newest);
    expect(html).toContain(
      '<span class="api-change-sign">−</span><code>GET /</code>',
    );
  });

  test("explains how to collect an empty history", () => {
    const html = renderApiSurfaceView({
      schemaVersion: API_SURFACE_SCHEMA_VERSION,
      generatedAt: "2026-12-02T00:00:00.000Z",
      days: [],
    });
    expect(html).toContain("bun run metrics:api");
  });
});
