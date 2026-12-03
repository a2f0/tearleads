import { describe, expect, test } from "bun:test";
import {
  API_ROUTES_MARKER,
  compareEndpoints,
  describeCommandFailure,
  diffEndpoints,
  endpointArea,
  normalizeHonoRoutes,
  normalizeRoutePath,
  orderedMethodCounts,
  parseCollectApiSurfaceArgs,
  parseProbeOutput,
  planApiSurfaceUpdate,
  summarizeEndpoints,
} from "./apiSurfaceLogic";

describe("apiSurfaceLogic", () => {
  test("writes Hono parameters, including constrained and optional ones, as OpenAPI templates", () => {
    expect(normalizeRoutePath("/documents/:documentId/sync")).toBe(
      "/documents/{documentId}/sync",
    );
    expect(normalizeRoutePath("/blobs/:id{[0-9a-f]+}/parts/:part?")).toBe(
      "/blobs/{id}/parts/{part}",
    );
    expect(normalizeRoutePath("/")).toBe("/");
  });

  test("normalizes a route table into sorted unique endpoints without middleware", () => {
    expect(
      normalizeHonoRoutes([
        { method: "ALL", path: "*" },
        { method: "POST", path: "/documents/:documentId/sync" },
        { method: "GET", path: "/" },
        { method: "get", path: "/" },
        { method: "DELETE", path: "/auth/sessions/:sessionId" },
        { method: "GET", path: "/auth/sessions/:sessionId" },
      ]),
    ).toEqual([
      "GET /",
      "GET /auth/sessions/{sessionId}",
      "DELETE /auth/sessions/{sessionId}",
      "POST /documents/{documentId}/sync",
    ]);
    expect(() =>
      normalizeHonoRoutes([{ method: "CONNECT", path: "/tunnel" }]),
    ).toThrow("Unexpected Hono route: CONNECT /tunnel");
  });

  test("orders endpoints by path, then conventional method order", () => {
    const sorted = ["POST /a", "DELETE /a", "GET /b", "GET /a", "PUT /a"].sort(
      compareEndpoints,
    );
    expect(sorted).toEqual([
      "GET /a",
      "POST /a",
      "PUT /a",
      "DELETE /a",
      "GET /b",
    ]);
  });

  test("reads the last marked route table and ignores app logging", () => {
    const table = [{ method: "GET", path: "/" }];
    const stdout = [
      "Connecting to redis...",
      `${API_ROUTES_MARKER}[]`,
      `${API_ROUTES_MARKER}${JSON.stringify(table)}`,
      "",
    ].join("\n");
    expect(parseProbeOutput(stdout)).toEqual(table);
    expect(() => parseProbeOutput("no table here")).toThrow(
      "printed no route table",
    );
    expect(() =>
      parseProbeOutput(`${API_ROUTES_MARKER}[{"method":"GET"}]`),
    ).toThrow("malformed route table");
  });

  test("diffs two days in endpoint order", () => {
    expect(
      diffEndpoints(
        ["GET /", "GET /a", "POST /a"],
        ["GET /", "POST /a", "PUT /a", "GET /b"],
      ),
    ).toEqual({ added: ["PUT /a", "GET /b"], removed: ["GET /a"] });
  });

  test("keeps recorded days only while they still match HEAD's commit days", () => {
    const recorded = [
      { date: "2026-11-29", revision: "aaa", endpoints: 1 },
      { date: "2026-11-30", revision: "bbb", endpoints: 2 },
    ];
    const advanced = planApiSurfaceUpdate(
      [
        { date: "2026-11-29", revision: "aaa" },
        { date: "2026-11-30", revision: "ccc" },
        { date: "2026-12-01", revision: "ddd" },
      ],
      recorded,
    );
    expect(advanced.keep).toEqual(recorded.slice(0, 1));
    expect(advanced.pending).toEqual([
      { date: "2026-11-30", revision: "ccc" },
      { date: "2026-12-01", revision: "ddd" },
    ]);

    const rewritten = planApiSurfaceUpdate(
      [
        { date: "2026-11-28", revision: "zzz" },
        { date: "2026-11-29", revision: "aaa" },
      ],
      recorded,
    );
    expect(rewritten.keep).toEqual([]);
    expect(rewritten.pending).toHaveLength(2);

    const behind = planApiSurfaceUpdate(
      [{ date: "2026-11-29", revision: "aaa" }],
      recorded,
    );
    expect(behind).toEqual({ keep: recorded.slice(0, 1), pending: [] });
  });

  test("groups endpoints by first path segment and method", () => {
    expect(endpointArea("GET /")).toBe("/");
    expect(endpointArea("GET /{id}")).toBe("/");
    expect(endpointArea("POST /auth/challenge")).toBe("/auth");
    const summary = summarizeEndpoints([
      "GET /",
      "POST /auth/challenge",
      "DELETE /auth/sessions/{sessionId}",
      "GET /auth/sessions/{sessionId}",
      "POST /documents",
    ]);
    expect(summary).toEqual({
      endpoints: 5,
      paths: 4,
      methods: { GET: 2, POST: 2, DELETE: 1 },
      areas: [
        {
          area: "/auth",
          endpoints: 3,
          methods: { POST: 1, DELETE: 1, GET: 1 },
          endpointList: [
            "POST /auth/challenge",
            "DELETE /auth/sessions/{sessionId}",
            "GET /auth/sessions/{sessionId}",
          ],
        },
        {
          area: "/",
          endpoints: 1,
          methods: { GET: 1 },
          endpointList: ["GET /"],
        },
        {
          area: "/documents",
          endpoints: 1,
          methods: { POST: 1 },
          endpointList: ["POST /documents"],
        },
      ],
    });
    expect(orderedMethodCounts({ DELETE: 1, POST: 1, GET: 1 })).toEqual([
      { method: "GET", count: 1 },
      { method: "POST", count: 1 },
      { method: "DELETE", count: 1 },
    ]);
  });

  test("accepts only --full", () => {
    expect(parseCollectApiSurfaceArgs([])).toEqual({ full: false });
    expect(parseCollectApiSurfaceArgs(["--full"])).toEqual({ full: true });
    expect(() => parseCollectApiSurfaceArgs(["--pr", "1"])).toThrow(
      "Unknown option: --pr",
    );
  });

  test("describes a failed command by its stderr tail, or by the error when it never ran", () => {
    // What execFileSync throws when the executable cannot be found.
    const spawnFailure = Object.assign(
      new Error('Executable not found in $PATH: "tearleads-metrics-missing"'),
      { stderr: null },
    );
    expect(describeCommandFailure(spawnFailure)).toBe(
      'Executable not found in $PATH: "tearleads-metrics-missing"',
    );
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
    const failed = Object.assign(new Error("exit 1"), {
      stderr: `${lines.join("\n")}\n`,
    });
    expect(describeCommandFailure(failed)).toBe(lines.slice(-15).join("\n"));
    expect(
      describeCommandFailure(
        Object.assign(new Error("ETIMEDOUT"), { stderr: "" }),
      ),
    ).toBe("ETIMEDOUT");
  });
});
