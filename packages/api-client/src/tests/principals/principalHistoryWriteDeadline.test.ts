import { expect, spyOn } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  isCommitOrganizationGroupPolicyOperationResponse,
} from "@tearleads/validators/operation";
import { http, passthrough } from "msw";
import { createPrincipalPolicyBundleResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  server as mockServer,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { principalPolicyAcknowledgementFor } from "../../../test/helpers/principalPolicyPage";
import { ApiRequestRuntime } from "../../apiRequestRuntime";
import { principalHistoryRequest } from "../../principalHistoryRequest";

for (const cancel of [false, true]) {
  testApiClient(
    `compound write ${cancel ? "keeps caller cancellation uncertain" : "waits for acknowledgement beyond the read deadline"}`,
    async () => {
      mockServer.use(
        http.all(/^http:\/\/127\.0\.0\.1:\d+\//, () => passthrough()),
      );
      const controller = new AbortController();
      const policy = principalPolicyAcknowledgementFor(
        createPrincipalPolicyBundleResponse(),
      );
      const acknowledgement = {
        groupPolicy: policy,
        organizationPolicy: policy,
      };
      let commits = 0;
      const timer = spyOn(globalThis, "setTimeout");
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          commits += 1;
          // Fire the real read timer after commit without sleeping 15 seconds.
          for (const [callback, delay, ...args] of timer.mock.calls) {
            if (delay === 15_000 && typeof callback === "function")
              callback(...args);
          }
          if (cancel) controller.abort();
          return Response.json(acknowledgement);
        },
      });
      try {
        const result = await principalHistoryRequest(
          new ApiRequestRuntime(server.url.origin),
          {
            method: "PUT",
            path: "/principal",
            body: "{}",
            operation: commitOrganizationGroupPolicyOperation,
            validator: (value): value is typeof acknowledgement =>
              isCommitOrganizationGroupPolicyOperationResponse(value),
            options: { signal: controller.signal, reportErrors: false },
          },
        );
        expect(commits).toBe(1);
        if (cancel)
          expect(result).toMatchObject({
            ok: false,
            kind: "outcome-unknown",
          });
        else expect(result).toEqual({ ok: true, data: acknowledgement });
      } finally {
        timer.mockRestore();
        await server.stop(true);
      }
    },
  );
}
