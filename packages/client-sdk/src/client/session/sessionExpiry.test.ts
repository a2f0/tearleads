import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import {
  quietLogger,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { Tearleads } from "../../Tearleads";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

for (const [sameUser, selected] of [
  [true, "org-1"],
  [true, "selected-org"],
  [false, "org-1"],
] as const) {
  test(`restored token renewal preserves the acknowledged user (same user: ${sameUser}, selected: ${selected})`, async () => {
    const { close, execSql } = await createTestExecSql(
      "session-expiry-identity-trust",
    );
    const previousFetch = globalThis.fetch;
    const requests: Array<{
      authorization: string | null;
      method: string | undefined;
      path: string;
    }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(String(input));
      const authorization = new Headers(init?.headers).get("authorization");
      requests.push({
        authorization,
        method: init?.method,
        path: url.pathname,
      });

      if (
        url.pathname === "/auth/sessions" &&
        authorization === "Bearer stale-token"
      ) {
        return jsonResponse(
          {
            code: SESSION_ERROR_CODES.refreshRequired,
            error: "Session expired",
          },
          { status: 401, statusText: "Unauthorized" },
        );
      }

      if (url.pathname === "/auth/challenge") {
        return jsonResponse({ challenge: "a".repeat(64) });
      }

      if (url.pathname === "/auth/verify") {
        return jsonResponse({
          rootContainerId: null,
          authenticated: true,
          wsTicket: "ws-ticket",
          isRoot: false,
          organizationId: "org-2",
          token: "fresh-token",
          userId: sameUser
            ? "22222222-2222-4222-8222-222222222222"
            : "11111111-1111-4111-8111-111111111111",
        });
      }

      if (
        url.pathname === "/auth/sessions" &&
        authorization === "Bearer fresh-token"
      ) {
        return jsonResponse({ sessions: [] });
      }

      throw new Error(`Unexpected request ${init?.method} ${url.pathname}`);
    }) as typeof fetch;

    try {
      const sdk = new Tearleads({
        apiBaseUrl: "https://api.example.test",
        blobStoreFactory: () => createMemoryBlobStore(),
        database: { execSql, id: "session-expiry-identity-trust" },
        logger: quietLogger,
      });
      await setGeneratedIdentity(sdk.identity);
      sdk.session.setContext({
        authToken: "stale-token",
        defaultOrganizationId: "org-1",
        isAuthenticated: true,
        isRoot: false,
        rootAcknowledgments: [],
        organizationId: selected,
        twoFactorDeviceToken: null,
        userId: "22222222-2222-4222-8222-222222222222",
      });

      if (!sameUser) {
        await expect(sdk.session.listSessions()).rejects.toBeInstanceOf(
          KeyingVerificationError,
        );
        expect(sdk.session.isAuthenticated).toBe(false);
        expect(
          requests.filter((request) => request.path === "/auth/sessions"),
        ).toHaveLength(1);
        return;
      }
      const before = sdk.runtime.input();
      await expect(sdk.session.listSessions()).resolves.toEqual([]);
      expect(sdk.domainScope).toBe(before.state.domainScope);
      expect(sdk.runtime.input().infra.execSql).toBe(before.infra.execSql);

      const signingFingerprint = sdk.identity.signingFingerprint;
      if (!signingFingerprint) throw new Error("expected signing fingerprint");
      expect(sdk.session.snapshot).toEqual({
        authToken: "fresh-token",
        containerId: null,
        defaultOrganizationId: "org-2",
        isAuthenticated: true,
        isRoot: false,
        rootAcknowledgments: [
          {
            signingFingerprint,
            userId: "22222222-2222-4222-8222-222222222222",
            organizationId: "org-2",
            rootContainerId: null,
          },
        ],
        organizationId: selected === "org-1" ? "org-2" : selected,
        pendingInitialSignIn: false,
        signInRefusal: null,
        twoFactorDeviceToken: null,
        userId: "22222222-2222-4222-8222-222222222222",
      });
      expect(requests).toEqual([
        {
          authorization: "Bearer stale-token",
          method: "GET",
          path: "/auth/sessions",
        },
        {
          authorization: "Bearer stale-token",
          method: "POST",
          path: "/auth/challenge",
        },
        {
          authorization: "Bearer stale-token",
          method: "POST",
          path: "/auth/verify",
        },
        {
          authorization: "Bearer fresh-token",
          method: "GET",
          path: "/auth/sessions",
        },
      ]);
    } finally {
      globalThis.fetch = previousFetch;
      close();
    }
  });
}
