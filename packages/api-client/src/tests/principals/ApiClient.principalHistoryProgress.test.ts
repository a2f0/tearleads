import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createErrorTrackingClient,
  createRenewingSessionClient,
  expiredSessionResponse,
} from "../../../test/helpers/client/httpTestHelpers";
import {
  commitGroupPolicyPayload,
  preparationPendingBody,
} from "../../../test/helpers/client/principalHistoryTestHelpers";
import { organizationPolicyHistoryResponseFor } from "../../../test/helpers/principalPolicyPage";
import { ApiClient } from "../../ApiClient";

const id = "11111111-1111-4111-8111-111111111111";
const groupId = "22222222-2222-4222-8222-222222222222";
const path = `${apiBaseUrl}/organizations/:organizationId/policy-history`;
const commitPath = `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`;

function stubPolicyHistoryPreparation(
  pendingRounds: number,
  stepForCall: (call: number) => number,
) {
  const history = organizationPolicyHistoryResponseFor(id);
  const calls = { count: 0 };
  server.use(
    http.get(path, () => {
      calls.count += 1;
      return calls.count <= pendingRounds
        ? HttpResponse.json(preparationPendingBody(stepForCall(calls.count)), {
            status: 202,
          })
        : HttpResponse.json(history);
    }),
  );
  return { calls, client: new ApiClient(apiBaseUrl), history };
}

for (const method of ["GET", "PUT"] as const) {
  testApiClient(
    `${method} policy accepts cancellation without a network error`,
    async () => {
      const { client, errors, networkErrors } = createErrorTrackingClient();
      const controller = new AbortController();
      let calls = 0;
      server.use(
        method === "GET"
          ? http.get(path, () => {
              calls += 1;
              controller.abort();
              return HttpResponse.json(preparationPendingBody(1), {
                status: 202,
              });
            })
          : http.put(commitPath, () => {
              calls += 1;
              controller.abort();
              return HttpResponse.json(preparationPendingBody(1), {
                status: 202,
              });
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
              commitGroupPolicyPayload(),
              options,
            );
      expect(result).toMatchObject({
        ok: false,
        kind: method === "GET" ? "cancelled" : "outcome-unknown",
      });
      expect(calls).toBe(1);
      expect(errors).toEqual([]);
      expect(networkErrors.count).toBe(0);
    },
  );
}

testApiClient(
  "changing progress permits more rounds than the page budget",
  async () => {
    const { calls, client, history } = stubPolicyHistoryPreparation(
      40,
      (call) => call,
    );
    expect(
      await client.getOrganizationPolicyHistoryResult(id, "state-hash"),
    ).toEqual({ ok: true, data: history });
    expect(calls.count).toBe(41);
  },
);

testApiClient(
  "a stalled policy read fails without poisoning the next attempt",
  async () => {
    const { calls, client, history } = stubPolicyHistoryPreparation(3, () => 1);
    const read = () =>
      client.getOrganizationPolicyHistoryResult(id, "state-hash", {
        reportErrors: false,
      });
    expect(await read()).toMatchObject({
      ok: false,
      code: "principal_history_preparation_stalled",
    });
    expect(await read()).toEqual({ ok: true, data: history });
    expect(calls.count).toBe(4);
  },
);

testApiClient(
  "an expired policy read renews and restarts without failing its caller",
  async () => {
    const { client, errors, renewals } = createRenewingSessionClient();
    let calls = 0;
    const history = organizationPolicyHistoryResponseFor(id);
    server.use(
      http.get(path, ({ request }) => {
        calls += 1;
        if (calls === 1) return expiredSessionResponse("Expired session");
        expect(request.headers.get("Authorization")).toBe(
          "Bearer renewed-session",
        );
        return HttpResponse.json(history);
      }),
    );
    expect(
      await client.getOrganizationPolicyHistoryResult(id, "state-hash"),
    ).toEqual({ ok: true, data: history });
    expect([calls, renewals.count, errors.length]).toEqual([2, 1, 0]);
  },
);

for (const status of [200, 400, 401, 403, 409, 500]) {
  testApiClient(
    `aborting while reading a ${status} policy body does not report a failure`,
    async () => {
      const { client, errors, networkErrors } = createErrorTrackingClient();
      const controller = new AbortController();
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
      expect(errors).toEqual([]);
      expect(networkErrors.count).toBe(0);
    },
  );
}
