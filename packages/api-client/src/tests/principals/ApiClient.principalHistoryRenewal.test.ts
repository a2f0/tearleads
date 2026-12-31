import { expect } from "bun:test";
import { HttpResponse, http, type PathParams } from "msw";
import { createPrincipalPolicyBundleResponse } from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createAuthenticatedClient,
  createRenewingSessionClient,
  expiredSessionResponse,
} from "../../../test/helpers/client/httpTestHelpers";
import { commitGroupPolicyPayload } from "../../../test/helpers/client/principalHistoryTestHelpers";
import {
  organizationPolicyHistoryResponseFor,
  principalPolicyAcknowledgementFor,
} from "../../../test/helpers/principalPolicyPage";
import {
  onSessionWrite,
  sendSessionWrite,
  sessionWriteAnswer,
} from "../../../test/helpers/sessionWrite";
import { ApiClient } from "../../ApiClient";

const firstId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const path = `${apiBaseUrl}/organizations/:organizationId/policy-history`;
const organizationIdOf = ({ organizationId }: PathParams) =>
  String(organizationId);
const expired = () => expiredSessionResponse("Expired session");

testApiClient(
  "policy reads reuse a concurrent verified session renewal",
  async () => {
    const { client, errors, renewals } = createRenewingSessionClient();
    let calls = 0;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    server.use(
      http.get(path, async ({ request, params }) => {
        const organizationId = organizationIdOf(params);
        calls += 1;
        if (request.headers.get("Authorization") === "Bearer renewed-session")
          return HttpResponse.json(
            organizationPolicyHistoryResponseFor(organizationId),
          );
        if (organizationId === firstId) {
          started.resolve();
          await release.promise;
        }
        return expired();
      }),
    );
    const first = client.getOrganizationPolicyHistoryResult(
      firstId,
      "state-hash",
    );
    await started.promise;
    try {
      expect(
        await client.getOrganizationPolicyHistoryResult(secondId, "state-hash"),
      ).toEqual({
        ok: true,
        data: organizationPolicyHistoryResponseFor(secondId),
      });
    } finally {
      release.resolve();
    }
    expect(await first).toEqual({
      ok: true,
      data: organizationPolicyHistoryResponseFor(firstId),
    });
    expect([calls, renewals.count, errors.length]).toEqual([4, 1, 0]);
  },
);

testApiClient(
  "an unrelated token replacement cannot restart an expired policy read",
  async () => {
    const client = createAuthenticatedClient("original-session");
    let readCalls = 0;
    server.use(
      http.get(path, () => {
        readCalls += 1;
        client.setAuthToken("different-identity-session");
        return expired();
      }),
    );
    const result = await client.getOrganizationPolicyHistoryResult(
      firstId,
      "state-hash",
    );
    expect(result).toMatchObject({ ok: false, kind: "http", status: 401 });
    expect(readCalls).toBe(1);
  },
);

testApiClient(
  "an acknowledged write survives verified renewals by another request",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("original");
    let renewals = 0;
    const installed = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<void>();
    client.setOnSessionExpired(async () => {
      client.setAuthToken(`renewed-${++renewals}`);
      if (renewals === 2) {
        installed.resolve();
        await verified.promise;
      }
      return true;
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const committed = {
      groupPolicy: principalPolicyAcknowledgementFor(
        createPrincipalPolicyBundleResponse(),
      ),
      organizationPolicy: principalPolicyAcknowledgementFor(
        createPrincipalPolicyBundleResponse(),
      ),
    };
    let rejectNext = true;
    server.use(
      http.put(
        `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`,
        async () => {
          started.resolve();
          await release.promise;
          return HttpResponse.json(committed);
        },
      ),
      onSessionWrite(() => {
        if (!rejectNext) return sessionWriteAnswer();
        rejectNext = false;
        return expiredSessionResponse("Expired");
      }),
    );
    const write = client.commitOrganizationGroupPolicyResult(
      firstId,
      secondId,
      commitGroupPolicyPayload(),
    );
    try {
      await started.promise;
      expect((await sendSessionWrite(client)).ok).toBe(true);
      rejectNext = true;
      const renewal = sendSessionWrite(client);
      await installed.promise;
      release.resolve();
      // The response arrives while the trusted handler is still verifying.
      // Give the completed HTTP response one event-loop turn to deliver.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      verified.resolve();
      expect((await renewal).ok).toBe(true);
      expect(renewals).toBe(2);
    } finally {
      verified.resolve();
      release.resolve();
    }
    await expect(write).resolves.toEqual({ ok: true, data: committed });
  },
);

testApiClient(
  "a principal write captures the verified bearer before a provisional change",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("original");
    const sent = Promise.withResolvers<string | null>();
    const answer = Promise.withResolvers<void>();
    const committed = {
      groupPolicy: principalPolicyAcknowledgementFor(
        createPrincipalPolicyBundleResponse(),
      ),
      organizationPolicy: principalPolicyAcknowledgementFor(
        createPrincipalPolicyBundleResponse(),
      ),
    };
    let write: Promise<unknown> | undefined;
    client.setOnSessionExpired(async () => {
      write = client.commitOrganizationGroupPolicyResult(
        firstId,
        secondId,
        commitGroupPolicyPayload(),
      );
      client.setAuthToken("provisional");
      await answer.promise;
      return true;
    });
    let expiredOnce = false;
    server.use(
      http.put(
        `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`,
        ({ request }) => {
          sent.resolve(request.headers.get("Authorization"));
          return HttpResponse.json(committed);
        },
      ),
      onSessionWrite(() => {
        if (expiredOnce) return sessionWriteAnswer();
        expiredOnce = true;
        return expired();
      }),
    );
    const renewal = sendSessionWrite(client);
    try {
      expect(await sent.promise).toBe("Bearer original");
    } finally {
      answer.resolve();
      await renewal;
      await write;
    }
  },
);

testApiClient(
  "a principal write started with a provisional token waits for its verification",
  async () => {
    const client = new ApiClient(apiBaseUrl);
    client.setAuthToken("original");
    let write: Promise<unknown> | undefined;
    let writeCalls = 0;
    client.setOnSessionExpired(() => {
      client.setAuthToken("candidate");
      write = client.commitOrganizationGroupPolicyResult(
        firstId,
        secondId,
        commitGroupPolicyPayload(),
      );
      return false;
    });
    server.use(
      http.put(
        `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`,
        () => {
          writeCalls++;
          return HttpResponse.json({ error: "unexpected" }, { status: 409 });
        },
      ),
      onSessionWrite(expired),
    );
    await sendSessionWrite(client);
    await expect(write).resolves.toMatchObject({
      ok: false,
      kind: "cancelled",
    });
    expect(writeCalls).toBe(0);
  },
);
