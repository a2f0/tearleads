import { expect } from "bun:test";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { createPrincipalPolicyRequest } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { organizationPolicyHistoryResponseFor } from "../test/helpers/principalPolicyPage";
import { ApiClient } from "./ApiClient";

const id = "11111111-1111-4111-8111-111111111111";
const groupId = "22222222-2222-4222-8222-222222222222";
const path = `${apiBaseUrl}/organizations/:organizationId/policy-history`;
const commitPath = `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`;
const pending = (step: number) => ({
  code: "principal_history_preparation_pending",
  committed: false,
  progressToken: step.toString(16).padStart(64, "0"),
});

for (const method of ["GET", "PUT"] as const) {
  testApiClient(
    `${method} policy accepts cancellation without a network error`,
    async () => {
      const client = new ApiClient(apiBaseUrl);
      const controller = new AbortController();
      let failures = 0;
      let calls = 0;
      client.setOnNetworkError(() => {
        failures += 1;
      });
      client.setOnError(() => {
        failures += 1;
      });
      server.use(
        method === "GET"
          ? http.get(path, () => {
              calls += 1;
              controller.abort();
              return HttpResponse.json(pending(1), { status: 202 });
            })
          : http.put(commitPath, () => {
              calls += 1;
              controller.abort();
              return HttpResponse.json(pending(1), { status: 202 });
            }),
      );
      const options = { signal: controller.signal };
      const result =
        method === "GET"
          ? await client.getOrganizationPolicyHistoryResult(
              id,
              "state-hash",
              options,
            )
          : await client.commitOrganizationGroupPolicyResult(
              id,
              groupId,
              {
                groupPolicy: createPrincipalPolicyRequest(),
                organizationPolicy: createPrincipalPolicyRequest(),
              },
              options,
            );
      expect(result).toMatchObject({
        ok: false,
        kind: method === "GET" ? "cancelled" : "outcome-unknown",
      });
      expect(calls).toBe(1);
      expect(failures).toBe(0);
    },
  );
}

testApiClient(
  "changing progress permits more rounds than the page budget",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    const history = organizationPolicyHistoryResponseFor(id);
    let calls = 0;
    server.use(
      http.get(path, () => {
        calls += 1;
        return calls <= 40
          ? HttpResponse.json(pending(calls), { status: 202 })
          : HttpResponse.json(history);
      }),
    );
    expect(
      await client.getOrganizationPolicyHistoryResult(id, "state-hash"),
    ).toEqual({ ok: true, data: history });
    expect(calls).toBe(41);
  },
);

testApiClient(
  "a stalled policy read fails without poisoning the next attempt",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    const history = organizationPolicyHistoryResponseFor(id);
    let calls = 0;
    server.use(
      http.get(path, () => {
        calls += 1;
        return calls <= 3
          ? HttpResponse.json(pending(1), { status: 202 })
          : HttpResponse.json(history);
      }),
    );
    const read = () =>
      client.getOrganizationPolicyHistoryResult(id, "state-hash", {
        reportErrors: false,
      });
    expect(await read()).toMatchObject({
      ok: false,
      code: "principal_history_preparation_stalled",
    });
    expect(await read()).toEqual({ ok: true, data: history });
    expect(calls).toBe(4);
  },
);

testApiClient(
  "an expired policy read renews and restarts without failing its caller",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("expired-session");
    let renewals = 0;
    let calls = 0;
    let errors = 0;
    client.setOnError(() => {
      errors += 1;
    });
    client.setOnSessionExpired(() => {
      renewals += 1;
      client.setAuthToken("renewed-session");
      return true;
    });
    const history = organizationPolicyHistoryResponseFor(id);
    server.use(
      http.get(path, ({ request }) => {
        calls += 1;
        if (calls === 1)
          return HttpResponse.json(
            {
              code: SESSION_ERROR_CODES.refreshRequired,
              error: "Expired session",
            },
            { status: 401 },
          );
        expect(request.headers.get("Authorization")).toBe(
          "Bearer renewed-session",
        );
        return HttpResponse.json(history);
      }),
    );
    expect(
      await client.getOrganizationPolicyHistoryResult(id, "state-hash"),
    ).toEqual({ ok: true, data: history });
    expect([calls, renewals, errors]).toEqual([2, 1, 0]);
  },
);

for (const status of [200, 400, 401, 403, 409, 500]) {
  testApiClient(
    `aborting while reading a ${status} policy body does not report a failure`,
    async () => {
      const client = new ApiClient(apiBaseUrl);
      const controller = new AbortController();
      let failures = 0;
      client.setOnError(() => {
        failures += 1;
      });
      client.setOnNetworkError(() => {
        failures += 1;
      });
      server.use(
        http.get(
          path,
          () =>
            new HttpResponse(
              new ReadableStream({
                start(stream) {
                  stream.enqueue(new TextEncoder().encode("{"));
                  setTimeout(() => {
                    controller.abort();
                    stream.error(
                      new DOMException("Request was aborted", "AbortError"),
                    );
                  }, 10);
                },
              }),
              { status, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      const result = await client.getOrganizationPolicyHistoryResult(
        id,
        "state-hash",
        { signal: controller.signal },
      );
      expect(result).toMatchObject({ ok: false, kind: "cancelled" });
      expect(controller.signal.aborted).toBe(true);
      if (!result.ok) client.getRequestFailure(result)?.report();
      expect(failures).toBe(0);
    },
  );
}
