import { expect } from "bun:test";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { createPrincipalPolicyBundleResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createAuthenticatedClient,
  createErrorTrackingClient,
  createRenewingSessionClient,
  expiredSessionResponse,
  withBufferedFetch,
} from "../../../test/helpers/client/httpTestHelpers";
import {
  commitGroupPolicyPayload,
  preparationPendingBody,
} from "../../../test/helpers/client/principalHistoryTestHelpers";
import {
  organizationPolicyHistoryResponseFor,
  principalPolicyAcknowledgementFor,
  principalPolicyBundleResponseFor,
} from "../../../test/helpers/principalPolicyPage";
import { ApiClient } from "../../ApiClient";

const organizationId = "11111111-1111-4111-8111-111111111111";
const groupId = "22222222-2222-4222-8222-222222222222";
const path = `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`;
const pending = preparationPendingBody();

testApiClient(
  "unchanged preparation progress stops without a lifetime attempt cap",
  async () => {
    let calls = 0;
    server.use(
      http.put(path, () => {
        calls += 1;
        return calls <= 3
          ? HttpResponse.json(pending, { status: 202 })
          : HttpResponse.json(response());
      }),
    );
    const client = new ApiClient(apiBaseUrl);
    expect(
      await client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        request(),
        { reportErrors: false },
      ),
    ).toMatchObject({
      ok: false,
      code: "principal_history_preparation_stalled",
    });
    expect(calls).toBe(3);
  },
);

testApiClient(
  "an expired preparation session renews without replaying its mutation",
  async () => {
    const { client, errors, renewals } = createRenewingSessionClient();
    let calls = 0;
    server.use(
      http.put(path, () => {
        calls += 1;
        return expiredSessionResponse("Expired session");
      }),
    );
    expect(
      await client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        request(),
      ),
    ).toMatchObject({
      ok: false,
      kind: "http",
      status: 401,
      code: SESSION_ERROR_CODES.refreshRequired,
    });
    expect(renewals.count).toBe(1);
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
  },
);
const request = commitGroupPolicyPayload;
const response = () => ({
  groupPolicy: principalPolicyAcknowledgementFor(
    createPrincipalPolicyBundleResponse(),
  ),
  organizationPolicy: principalPolicyAcknowledgementFor(
    createPrincipalPolicyBundleResponse(),
  ),
});

testApiClient(
  "principal preparation retries preserve the original request bytes",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("same-session");
    const input = request();
    const expected = JSON.stringify(input);
    const bodies: string[] = [];
    const committed = response();
    server.use(
      http.put(path, async ({ request }) => {
        bodies.push(await request.text());
        expect(request.headers.get("authorization")).toBe(
          "Bearer same-session",
        );
        input.groupPolicy.state.version += 1;
        return bodies.length < 3
          ? HttpResponse.json(pending, { status: 202 })
          : HttpResponse.json(committed);
      }),
    );
    await expect(
      client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        input,
      ),
    ).resolves.toEqual({ ok: true, data: committed });
    expect(bodies).toEqual([expected, expected, expected]);
  },
);

for (const status of [200, 202]) {
  testApiClient(
    `malformed preparation response at ${status} never retries`,
    async () => {
      let calls = 0;
      server.use(
        http.put(path, () => {
          calls += 1;
          return calls === 1
            ? HttpResponse.json({ ...pending, committed: true }, { status })
            : HttpResponse.json(response());
        }),
      );
      const client = new ApiClient(apiBaseUrl);
      expect(
        await client.commitOrganizationGroupPolicyResult(
          organizationId,
          groupId,
          request(),
          { reportErrors: false },
        ),
      ).toMatchObject({ ok: false, kind: "outcome-unknown", status: null });
      expect(calls).toBe(1);
    },
  );
}

testApiClient(
  "transport failure after preparation never assumes rollback",
  async () => {
    let calls = 0;
    server.use(
      http.put(path, () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json(pending, { status: 202 })
          : HttpResponse.error();
      }),
    );
    const client = new ApiClient(apiBaseUrl);
    expect(
      await client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        request(),
        { reportErrors: false },
      ),
    ).toMatchObject({ ok: false, kind: "outcome-unknown", status: null });
    expect(calls).toBe(2);
  },
);

for (const stop of ["abort", "identity"] as const) {
  testApiClient(
    `${stop} changes stop preparation before another request`,
    async () => {
      const { client, networkErrors } = createErrorTrackingClient();
      const controller = new AbortController();
      let calls = 0;
      server.use(
        http.put(path, () => {
          calls += 1;
          if (stop === "abort") controller.abort();
          else client.setAuthToken("different-session");
          return HttpResponse.json(pending, { status: 202 });
        }),
      );
      expect(
        await client.commitOrganizationGroupPolicyResult(
          organizationId,
          groupId,
          request(),
          {
            reportErrors: false,
            signal: controller.signal,
          },
        ),
      ).toMatchObject({ ok: false, kind: "outcome-unknown", status: null });
      expect(calls).toBe(1);
      expect(networkErrors.count).toBe(0);
    },
  );
}

testApiClient(
  "a preparation request never replays under a replacement session",
  async () => {
    const client = createAuthenticatedClient("original-session");
    let attempts = 0;
    server.use(
      http.put(path, () => {
        attempts += 1;
        if (attempts === 1) return HttpResponse.json(pending, { status: 202 });
        if (attempts === 2) {
          client.setAuthToken("replacement-session");
          return expiredSessionResponse("Session expired");
        }
        return HttpResponse.json(response());
      }),
    );
    expect(
      await client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        request(),
        { reportErrors: false },
      ),
    ).toMatchObject({ ok: false });
    expect(attempts).toBe(2);
  },
);

testApiClient(
  "a final response cannot escape after the request's identity changed",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("original-session");
    server.use(
      http.put(path, () => {
        client.setAuthToken("replacement-session");
        return HttpResponse.json(response());
      }),
    );
    expect(
      await client.commitOrganizationGroupPolicyResult(
        organizationId,
        groupId,
        request(),
        { reportErrors: false },
      ),
    ).toMatchObject({ ok: false, kind: "outcome-unknown" });
  },
);

testApiClient(
  "policy reads and organization writes handle preparation",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    let reads = 0;
    let writes = 0;
    const bundle = principalPolicyBundleResponseFor(
      "organization",
      organizationId,
    );
    const history = organizationPolicyHistoryResponseFor(organizationId);
    const committed = {
      groupPolicy: principalPolicyAcknowledgementFor(bundle),
      organizationPolicy: principalPolicyAcknowledgementFor(bundle),
    };
    server.use(
      http.get(
        `${apiBaseUrl}/organizations/:organizationId/policy-history`,
        () => {
          reads += 1;
          return reads === 1
            ? HttpResponse.json(pending, { status: 202 })
            : HttpResponse.json(history);
        },
      ),
      http.put(path, () => {
        writes += 1;
        return writes === 1
          ? HttpResponse.json(pending, { status: 202 })
          : HttpResponse.json(committed);
      }),
    );
    expect(
      await client.getOrganizationPolicyHistoryResult(
        organizationId,
        "state-hash",
      ),
    ).toEqual({ ok: true, data: history });
    expect(
      await client.commitOrganizationGroupPolicy(
        organizationId,
        groupId,
        request(),
      ),
    ).toEqual(committed);
    expect([reads, writes]).toEqual([2, 2]);
  },
);

testApiClient(
  "a signed-out renewal preserves the definitive 401 for a prepared write",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("expired");
    client.setOnSessionExpired(() => {
      client.setAuthToken(null, { boundary: "renewal-refused" });
      return false;
    });
    server.use(
      http.put(path, () =>
        HttpResponse.json(
          {
            code: SESSION_ERROR_CODES.refreshRequired,
            error: "Expired session",
          },
          { status: 401 },
        ),
      ),
    );
    const result = await client.commitOrganizationGroupPolicyResult(
      organizationId,
      groupId,
      request(),
    );
    expect(result).toMatchObject({
      ok: false,
      kind: "http",
      status: 401,
      code: SESSION_ERROR_CODES.refreshRequired,
    });
    if (!result.ok)
      expect(
        client.getRequestFailure({ method: result.method, path: result.path }),
      ).toBeNull();
  },
);

testApiClient(
  "a new sign-in with the same bearer stops the next preparation request",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("same");
    let calls = 0;
    server.use(
      http.put(path, () => {
        if (++calls > 1) return HttpResponse.json(response());
        // The first response is decoded before the continuation delay expires.
        setTimeout(
          () => client.setAuthToken("same", { boundary: "replacement" }),
          0,
        );
        return HttpResponse.json(pending, { status: 202 });
      }),
    );
    const result = await client.commitOrganizationGroupPolicyResult(
      organizationId,
      groupId,
      request(),
    );
    expect(result).toMatchObject({ ok: false, kind: "cancelled" });
    expect(calls).toBe(1);
  },
);

testApiClient(
  "a concurrent renewal refusal preserves a 401 whose body is still being read",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("expired");
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class BufferedRefusal extends Response {
      override async text() {
        reading.resolve();
        await release.promise;
        return JSON.stringify({
          code: SESSION_ERROR_CODES.refreshRequired,
          error: "Expired session",
        });
      }
    }
    await withBufferedFetch(
      () => new BufferedRefusal(null, { status: 401 }),
      async () => {
        const pendingCommit = client.commitOrganizationGroupPolicyResult(
          organizationId,
          groupId,
          request(),
        );
        await reading.promise;
        client.setAuthToken(null, { boundary: "renewal-refused" });
        release.resolve();
        const result = await pendingCommit;
        expect(result).toMatchObject({
          ok: false,
          kind: "http",
          status: 401,
          code: SESSION_ERROR_CODES.refreshRequired,
        });
        if (!result.ok) expect(client.getRequestFailure(result)).toBeNull();
      },
      () => release.resolve(),
    );
  },
);
