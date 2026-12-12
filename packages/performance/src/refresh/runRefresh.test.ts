import { expect, test } from "bun:test";
import type { ApiRequestMetricsSnapshot } from "@tearleads/client-sdk";
import type { OpenedReloadSdk } from "../reload/reloadAccount";
import type { RefreshMode } from "./options";
import {
  requestCountsSince,
  runRefresh,
  showPeerFolder,
  visibleDocuments,
} from "./runRefresh";

type Endpoint = ApiRequestMetricsSnapshot["endpoints"][number];

function endpoint(method: string, path: string, total: number): Endpoint {
  return {
    method,
    path,
    total,
    inFlight: 0,
    succeeded: total,
    failed: 0,
    cancelled: 0,
    duration: null,
    serverDuration: null,
    databaseDuration: null,
  };
}

test("requestCountsSince counts each route's requests between snapshots", () => {
  expect(
    requestCountsSince(
      [
        endpoint("POST", "/containers/documents/query", 3),
        endpoint("POST", "/containers/parent-lanes/query", 1),
      ],
      [
        endpoint("POST", "/containers/documents/query", 4),
        endpoint("POST", "/containers/parent-lanes/query", 1),
        endpoint("POST", "/documents/pulls/query", 2),
      ],
    ),
  ).toEqual([
    { route: "POST /documents/pulls/query", count: 2 },
    { route: "POST /containers/documents/query", count: 1 },
  ]);
});

test("visibleDocuments counts the distinct documents one folder lists", () => {
  const snapshot = {
    documentSummariesByContainerId: new Map([
      ["folder", [{ id: "a" }, { id: "b" }, { id: "a" }]],
      ["other", [{ id: "c" }]],
    ]),
  };
  expect(visibleDocuments(snapshot, "folder")).toBe(2);
  expect(visibleDocuments(snapshot, "unlisted")).toBe(0);
});

/** A running SDK whose refresh adds requests and one shown note. */
function fakeTarget() {
  const calls: string[] = [];
  let endpoints: Endpoint[] = [
    endpoint("POST", "/containers/parent-lanes/query", 5),
  ];
  let shown = [{ id: "a" }];
  const snapshot = (): ApiRequestMetricsSnapshot => ({
    startedAt: "",
    total: endpoints.reduce((sum, item) => sum + item.total, 0),
    inFlight: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    endpoints,
  });
  const refreshed = async (mode: RefreshMode) => {
    calls.push(mode);
    endpoints = [
      endpoint("POST", "/containers/parent-lanes/query", 6),
      endpoint("POST", "/containers/documents/query", 1),
    ];
    shown = [{ id: "a" }, { id: "b" }];
  };
  const opened = {
    sdk: {
      identity: { signingFingerprint: null },
      deviceFirst: {
        open: () => ({
          reconciler: {
            catchUpNow: () => refreshed("catch-up"),
            reconcileNow: () => refreshed("rebuild"),
          },
          view: {
            getSnapshot: () => ({
              documentSummariesByContainerId: new Map([["folder", shown]]),
            }),
            setActiveContainer: (containerId: string) => {
              calls.push(`show ${containerId}`);
            },
          },
        }),
      },
    },
    metrics: { getSnapshot: snapshot },
  } as unknown as OpenedReloadSdk;
  const target = {
    peerFolder: () => "folder",
    running: () => opened,
    quiet: (started: number) => {
      calls.push(`quiet ${started > 0}`);
      return {
        totals: () => ({ total: snapshot().total, inFlight: 0, endpoints }),
        settled: Promise.resolve(12.4),
      };
    },
  };
  return { calls, target };
}

test("runRefresh runs the mode's refresh and counts only its own requests", async () => {
  for (const mode of ["catch-up", "rebuild"] as const) {
    const { calls, target } = fakeTarget();
    expect(await runRefresh(target, mode)).toEqual({
      settledMs: 12,
      requests: 2,
      byRoute: [
        { route: "POST /containers/documents/query", count: 1 },
        { route: "POST /containers/parent-lanes/query", count: 1 },
      ],
      visibleBefore: 1,
      visibleAfter: 2,
    });
    expect(calls).toEqual([mode, "quiet true"]);
  }
});

test("showPeerFolder shows the peer folder and waits for quiet", async () => {
  const { calls, target } = fakeTarget();
  await showPeerFolder(target);
  expect(calls).toEqual(["show folder", "quiet true"]);
});
