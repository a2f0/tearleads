import { expect } from "bun:test";
import { createPrincipalPolicyBundleResponse } from "../../../test/helpers/apiClientTestFactories";
import { testApiClient } from "../../../test/helpers/apiClientTestHarness";
import {
  allowLoopback,
  createSlowJsonBodyResponse,
  expectCancelledContextChanged,
  preparationPendingBody,
  runPrincipalHistoryObjectRequest,
  runPrincipalPolicyDeadlineRequest,
} from "../../../test/helpers/client/principalHistoryTestHelpers";
import { principalPolicyPageResponse } from "../../../test/helpers/principalPolicyPage";
import { ApiRequestRuntime } from "../../apiRequestRuntime";

for (const method of ["GET", "PUT"] as const) {
  testApiClient(
    `${method} principal response timeout releases the request without an automatic replay`,
    async () => {
      allowLoopback();
      let requests = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch() {
          requests += 1;
          await Bun.sleep(350);
          return Response.json({});
        },
      });
      const runtime = new ApiRequestRuntime(server.url.origin);
      try {
        const result = await runPrincipalHistoryObjectRequest(runtime, method, {
          requestTimeoutMs: 100,
        });
        expect(result).toMatchObject({
          ok: false,
          kind: method === "GET" ? "network" : "outcome-unknown",
          code:
            method === "GET"
              ? "principal_history_request_timed_out"
              : "principal_history_outcome_unknown",
        });
        expect(requests).toBe(1);
      } finally {
        await server.stop(true);
      }
    },
  );
}

testApiClient(
  "forward preparation progress gets a new response deadline every round",
  async () => {
    allowLoopback();
    let calls = 0;
    const bundle = createPrincipalPolicyBundleResponse();
    const page = principalPolicyPageResponse(bundle);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        calls += 1;
        await Bun.sleep(200);
        return calls <= 4
          ? Response.json(preparationPendingBody(calls), { status: 202 })
          : Response.json(page);
      },
    });
    try {
      const result = await runPrincipalPolicyDeadlineRequest(
        new ApiRequestRuntime(server.url.origin),
        500,
      );
      expect(result).toEqual({ ok: true, data: page });
      expect(calls).toBe(5);
    } finally {
      await server.stop(true);
    }
  },
);

testApiClient(
  "a response body cannot outlive its principal request deadline",
  async () => {
    allowLoopback();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return createSlowJsonBodyResponse(350, (handle) => {
          timer = handle;
        });
      },
    });
    try {
      const result = await runPrincipalPolicyDeadlineRequest(
        new ApiRequestRuntime(server.url.origin),
        100,
      );
      expect(result).toMatchObject({
        ok: false,
        code: "principal_history_request_timed_out",
      });
    } finally {
      clearTimeout(timer);
      await server.stop(true);
    }
  },
);

testApiClient(
  "caller cancellation keeps its own reason under a request deadline",
  async () => {
    allowLoopback();
    const controller = new AbortController();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        controller.abort();
        await Bun.sleep(350);
        return Response.json({});
      },
    });
    try {
      const result = await runPrincipalPolicyDeadlineRequest(
        new ApiRequestRuntime(server.url.origin),
        1_000,
        { reportErrors: false, signal: controller.signal },
      );
      expectCancelledContextChanged(result);
    } finally {
      await server.stop(true);
    }
  },
);
