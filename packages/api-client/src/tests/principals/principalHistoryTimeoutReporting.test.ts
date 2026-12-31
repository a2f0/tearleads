import { expect } from "bun:test";
import { testApiClient } from "../../../test/helpers/apiClientTestHarness";
import {
  allowLoopback,
  createSlowJsonBodyResponse,
  runPrincipalHistoryObjectRequest,
} from "../../../test/helpers/client/principalHistoryTestHelpers";
import { ApiRequestRuntime } from "../../apiRequestRuntime";

for (const phase of ["headers", "body"] as const) {
  for (const outcome of ["timeout", "silent-timeout", "cancelled"] as const) {
    testApiClient(
      `principal GET ${outcome} during ${phase} reports its final classification once`,
      async () => {
        allowLoopback();
        const controller = new AbortController();
        let bodyTimer: ReturnType<typeof setTimeout> | undefined;
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch() {
            if (outcome === "cancelled")
              cancelTimer = setTimeout(() => controller.abort(), 10);
            if (phase === "body")
              return createSlowJsonBodyResponse(200, (handle) => {
                bodyTimer = handle;
              });
            await Bun.sleep(200);
            return Response.json({});
          },
        });
        const runtime = new ApiRequestRuntime(server.url.origin);
        const errors: string[] = [];
        let networkErrors = 0;
        runtime.setOnError((message) => errors.push(message));
        runtime.setOnNetworkError(() => {
          networkErrors += 1;
        });
        try {
          const result = await runPrincipalHistoryObjectRequest(
            runtime,
            "GET",
            {
              options: {
                reportErrors: outcome !== "silent-timeout",
                signal: controller.signal,
              },
              requestTimeoutMs: 75,
            },
          );
          expect(result).toMatchObject({
            ok: false,
            kind: outcome === "cancelled" ? "cancelled" : "network",
            code:
              outcome === "cancelled"
                ? "principal_history_context_changed"
                : "principal_history_request_timed_out",
          });
          expect(errors).toEqual(
            outcome === "timeout"
              ? ["Principal history request timed out"]
              : [],
          );
          expect(networkErrors).toBe(outcome === "cancelled" ? 0 : 1);
        } finally {
          clearTimeout(bodyTimer);
          clearTimeout(cancelTimer);
          await server.stop(true);
        }
      },
    );
  }
}
