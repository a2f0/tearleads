import { expect, test } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createContainerMutationRequest,
  createDocumentSyncRequest,
  createUserIdentityResponse,
} from "../../../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  recordedRoute,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import {
  createErrorTrackingClient,
  createRenewingSessionClient,
  expectAuthorizedGetCalls,
  expiredSessionResponse,
} from "../../../test/helpers/client/httpTestHelpers";
import { ApiClient } from "../../ApiClient";
import { errorMessage } from "../../requestInternals";

function unauthorizedExpiredSession(): Response {
  return expiredSessionResponse("Session expired", "Unauthorized");
}

function createThrowingRenewalClient(method: "get" | "post", path: string) {
  server.use(http[method](`${apiBaseUrl}${path}`, unauthorizedExpiredSession));
  const { client, errors } = createErrorTrackingClient();
  client.setAuthToken("stale-token");
  client.setOnSessionExpired(() => {
    throw new Error("local key unavailable");
  });
  return { client, errors };
}

testApiClient(
  "normalizes base URL and includes authorization headers",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      recordedRoute("get", "/", calls, () =>
        HttpResponse.json({ message: "ok" }),
      ),
    );

    const client = new ApiClient(`${apiBaseUrl}/`);
    client.setAuthToken("abc");

    await client.getHealth();

    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) {
      throw new Error("expected getHealth HTTP call");
    }
    expect(call.authorization).toBe("Bearer abc");
    expect(call.contentType).toBeNull();
    expect(call.url).toBe(`${apiBaseUrl}/`);
  },
);

testApiClient("accepts missing base URL inputs", () => {
  expect(new ApiClient().getAuthToken()).toBeNull();
  expect(new ApiClient(null).getAuthToken()).toBeNull();
});

testApiClient(
  "allows public methods to be called after destructuring",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      recordedRoute("get", "/", calls, () =>
        HttpResponse.json({ message: "ok" }),
      ),
    );

    const client = new ApiClient(apiBaseUrl);
    const { getHealth, setAuthToken } = client;

    setAuthToken("abc");
    await getHealth();

    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) {
      throw new Error("expected destructured getHealth HTTP call");
    }
    expect(call.authorization).toBe("Bearer abc");
    expect(call.contentType).toBeNull();
  },
);

testApiClient("escapes dynamic route path segments", async () => {
  const calls: CapturedHttpCall[] = [];
  server.use(
    http.get(
      `${apiBaseUrl}/auth/user-identity/:userId`,
      async ({ request }) => {
        calls.push(await captureHttpCall(request));
        return HttpResponse.json(
          createUserIdentityResponse("user/id with space"),
        );
      },
    ),
  );

  const client = new ApiClient(apiBaseUrl);

  await expect(client.getUserIdentity("user/id with space")).resolves.toEqual(
    createUserIdentityResponse("user/id with space"),
  );

  expect(calls[0]?.url).toBe(
    `${apiBaseUrl}/auth/user-identity/user%2Fid%20with%20space`,
  );
});

testApiClient("caches user identity requests until auth changes", async () => {
  const calls: CapturedHttpCall[] = [];
  server.use(
    http.get(
      `${apiBaseUrl}/auth/user-identity/:userId`,
      async ({ params, request }) => {
        calls.push(await captureHttpCall(request));
        const { userId } = params as { userId: string };
        return HttpResponse.json(createUserIdentityResponse(userId));
      },
    ),
  );

  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken("token-1");

  const [first, second] = await Promise.all([
    client.getUserIdentity("user-1"),
    client.getUserIdentity("user-1"),
  ]);
  const third = await client.getUserIdentity("user-1");
  client.setAuthToken("token-2");
  const fourth = await client.getUserIdentity("user-1");

  expect(first).toEqual(createUserIdentityResponse("user-1"));
  expect(second).toEqual(first);
  expect(third).toEqual(first);
  expect(fourth).toEqual(first);
  expectAuthorizedGetCalls(calls, "/auth/user-identity/user-1", [
    "token-1",
    "token-2",
  ]);
});

testApiClient("uses auth session management routes", async () => {
  const calls: CapturedHttpCall[] = [];
  const sessionId = "a".repeat(64);
  const expectedSession = {
    id: sessionId,
    createdAt: "2026-05-22T12:00:00.000Z",
    deviceId: null,
    ipAddresses: ["198.51.100.10"],
    isCurrent: true,
    lastActiveAt: "2026-05-22T12:05:00.000Z",
    lastActiveIp: "198.51.100.10",
    signingKeyFingerprint: "signing-fingerprint",
  };
  server.use(
    http.all(`${apiBaseUrl}/auth/*`, async ({ request }) => {
      calls.push(await captureHttpCall(request));

      if (request.method === "GET" && request.url.endsWith("/sessions")) {
        return HttpResponse.json({ sessions: [expectedSession] });
      }

      return HttpResponse.json({ message: "ok" });
    }),
  );

  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken("abc");

  expect(await client.listSessions()).toEqual({
    sessions: [expectedSession],
  });
  expect(await client.destroySession(sessionId)).toEqual({ message: "ok" });
  expect(await client.logout()).toEqual({ message: "ok" });

  expect(
    calls.map((call) => ({
      authorization: call.authorization,
      body: call.body,
      input: call.url,
      method: call.method,
    })),
  ).toEqual([
    {
      authorization: "Bearer abc",
      body: null,
      input: `${apiBaseUrl}/auth/sessions`,
      method: "GET",
    },
    {
      authorization: "Bearer abc",
      body: "",
      input: `${apiBaseUrl}/auth/sessions/${sessionId}`,
      method: "DELETE",
    },
    {
      authorization: "Bearer abc",
      body: "",
      input: `${apiBaseUrl}/auth/logout`,
      method: "POST",
    },
  ]);
});

testApiClient("returns null on network error", async () => {
  server.use(
    http.get(`${apiBaseUrl}/`, () => {
      return HttpResponse.error();
    }),
  );

  const client = new ApiClient(apiBaseUrl);
  expect(await client.getHealth()).toBeNull();
});

testApiClient(
  "includes backend error details in onError output for non-2xx responses",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/containers/:containerId/share`, () => {
        return HttpResponse.json(
          {
            error: "Stale container manifest",
          },
          {
            status: 409,
            statusText: "Conflict",
          },
        );
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const errors: string[] = [];
    client.setOnError((message) => {
      errors.push(message);
    });

    expect(
      await client.shareContainer(
        "container-1",
        createContainerMutationRequest(),
      ),
    ).toBeNull();
    expect(errors).toEqual([
      "POST /containers/container-1/share: 409 Conflict: Stale container manifest",
    ]);
  },
);

testApiClient(
  "renews expired auth tokens and retries the original request",
  async () => {
    const calls: CapturedHttpCall[] = [];
    server.use(
      recordedRoute("get", "/auth/user-identity/:userId", calls, (params) => {
        if (calls.at(-1)?.authorization === "Bearer stale-token") {
          return unauthorizedExpiredSession();
        }
        const { userId } = params as { userId: string };
        return HttpResponse.json(createUserIdentityResponse(userId));
      }),
    );

    const { client, errors, renewals } = createRenewingSessionClient({
      initialToken: "stale-token",
      renewedToken: "fresh-token",
    });

    await expect(client.getUserIdentity("user-1")).resolves.toEqual(
      createUserIdentityResponse("user-1"),
    );

    expect(renewals.count).toBe(1);
    expect(errors).toEqual([]);
    expectAuthorizedGetCalls(calls, "/auth/user-identity/user-1", [
      "stale-token",
      "fresh-token",
    ]);
  },
);

testApiClient(
  "reports the session error when renewal throws synchronously",
  async () => {
    const { client, errors } = createThrowingRenewalClient(
      "get",
      "/auth/user-identity/:userId",
    );

    await expect(client.getUserIdentity("user-1")).resolves.toBeNull();

    // The thrown renewal error is surfaced as a diagnostic (so a failing silent
    // re-auth is not swallowed) in addition to the downstream 401.
    expect(errors).toEqual([
      "Session refresh failed: local key unavailable",
      "GET /auth/user-identity/user-1: 401 Unauthorized: Session expired",
    ]);
  },
);

testApiClient(
  "suppresses the session refresh error when reportErrors is false",
  async () => {
    const { client, errors } = createThrowingRenewalClient(
      "post",
      "/documents/:documentId/sync",
    );

    const result = await client.syncDocumentResult(
      "doc-1",
      createDocumentSyncRequest(),
      { reportErrors: false },
    );

    // reportErrors:false must suppress both the refresh diagnostic and the
    // downstream HTTP error, matching every other failure on this path.
    expect(result.ok).toBe(false);
    expect(errors).toEqual([]);
  },
);

testApiClient("does not renew expired sessions for logout", async () => {
  server.use(
    http.post(`${apiBaseUrl}/auth/logout`, () => unauthorizedExpiredSession()),
  );

  const { client, errors, renewals } = createRenewingSessionClient({
    initialToken: "stale-token",
    renewedToken: "fresh-token",
  });

  await expect(client.logout()).resolves.toBeNull();

  expect(renewals.count).toBe(0);
  expect(errors).toEqual([
    "POST /auth/logout: 401 Unauthorized: Session expired",
  ]);
});

testApiClient(
  "returns document sync failures without reporting when requested",
  async () => {
    server.use(
      http.post(`${apiBaseUrl}/documents/:documentId/sync`, () => {
        return HttpResponse.json(
          {
            code: "document_sync_state_stale",
            error: "Document KEK targets are stale",
          },
          {
            status: 409,
            statusText: "Conflict",
          },
        );
      }),
    );

    const client = new ApiClient(apiBaseUrl);
    const errors: string[] = [];
    client.setOnError((message) => {
      errors.push(message);
    });

    const result = await client.syncDocumentResult(
      "document-1",
      createDocumentSyncRequest(),
      { reportErrors: false },
    );

    expect(result.ok).toBe(false);
    expect(errors).toEqual([]);
    if (result.ok) {
      throw new Error("Expected document sync result failure");
    }
    expect(result.code).toBe("document_sync_state_stale");
    expect(result.status).toBe(409);
    expect(result.message).toBe(
      "POST /documents/document-1/sync: 409 Conflict: Document KEK targets are stale",
    );

    result.report();
    expect(errors).toEqual([
      "POST /documents/document-1/sync: 409 Conflict: Document KEK targets are stale",
    ]);
  },
);

test("errorMessage extracts a message across realms and falls back", () => {
  expect(errorMessage(new Error("boom"))).toBe("boom");
  // Cross-realm error (e.g. thrown in a web worker): instanceof Error fails, so
  // duck-type a string `message`.
  expect(errorMessage({ message: "worker boom" })).toBe("worker boom");
  // Non-error-shaped values fall back to String().
  expect(errorMessage({ message: 42 })).toBe("[object Object]");
  expect(errorMessage("plain string")).toBe("plain string");
  expect(errorMessage(null)).toBe("null");
});
