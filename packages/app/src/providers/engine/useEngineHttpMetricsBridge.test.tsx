import { afterEach, expect, test } from "bun:test";
import type { EngineClient } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import { getApiRequestMetrics } from "../api/apiRequestMetrics";
import { useEngineHttpMetricsBridge } from "./useEngineHttpMetricsBridge";

type HttpMetricListener = Parameters<
  NonNullable<EngineClient["onHttpMetric"]>
>[0];

const API = "https://api.example.test";
const IDENTITY = "fingerprint-1";

afterEach(cleanup);

/** The bridge on an engine whose requests the test reports itself. */
function renderBridge(namespace: string) {
  const listeners = new Set<HttpMetricListener>();
  const engineClient: EngineClient = {
    ...createFakeEngineClient().client,
    onHttpMetric: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const view = renderHook(() =>
    useEngineHttpMetricsBridge({
      apiBaseUrl: API,
      engineClient,
      localIdentityNamespace: namespace,
      signingFingerprint: IDENTITY,
    }),
  );
  return {
    endpoints: () =>
      getApiRequestMetrics(API, namespace).getSnapshot(IDENTITY).endpoints,
    report: (...[event]: Parameters<HttpMetricListener>) => {
      for (const listener of listeners) listener(event);
    },
    unmount: view.unmount,
  };
}

const SESSIONS = `${API}/auth/sessions`;

const start = (requestId: number, url = SESSIONS) =>
  ({ method: "GET", phase: "start", requestId, url }) as const;

const finish = (
  requestId: number,
  outcome: "failed" | "succeeded",
  url = SESSIONS,
) => ({ method: "GET", outcome, phase: "finish", requestId, url }) as const;

test("the engine's requests are counted by operation, with the server's timing", () => {
  const { endpoints, report } = renderBridge("bridge-timing");
  report(start(1));
  expect(endpoints()).toMatchObject([{ inFlight: 1, succeeded: 0 }]);

  report({
    ...finish(1, "succeeded"),
    serverTiming: "total;dur=42, db;dur=17",
  });
  expect(endpoints()).toMatchObject([
    {
      databaseDuration: { samples: 1, totalMs: 17 },
      inFlight: 0,
      method: "GET",
      path: "/auth/sessions",
      serverDuration: { samples: 1, totalMs: 42 },
      succeeded: 1,
    },
  ]);
});

test("a request without the server's timing counts, and one to another origin does not", () => {
  const { endpoints, report } = renderBridge("bridge-origins");
  const elsewhere = "https://elsewhere.example.test/auth/sessions";
  report(start(1, elsewhere));
  report(finish(1, "succeeded", elsewhere));
  expect(endpoints()).toEqual([]);

  report(start(2));
  report(finish(2, "failed"));
  expect(endpoints()).toMatchObject([
    { databaseDuration: null, failed: 1, serverDuration: null, total: 1 },
  ]);
});

test("requests still running when the bridge goes away count as cancelled", () => {
  const { endpoints, report, unmount } = renderBridge("bridge-unmount");
  report(start(1));
  unmount();
  expect(endpoints()).toMatchObject([{ cancelled: 1, inFlight: 0, total: 1 }]);
});
