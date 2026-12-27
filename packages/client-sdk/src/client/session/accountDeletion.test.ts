import { afterEach, expect, mock, test } from "bun:test";
import { AccountDeletedError } from "@tearleads/api-client";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { EngineClient } from "../../engine";
import { deleteAccount as deleteAccountViaEngine } from "../../engine-workflows/auth/engineAccountDeletion";
import { rethrowKnownEngineLoginError } from "../../engine-workflows/auth/engineAuthSessionHelpers";
import { EngineRemoteWorkflowError } from "../../engine-workflows/engineRemoteWorkflow";
import { createEngineRuntimeShell } from "../runtime/engineRuntimeShell";
import {
  AccountDeletionRequestError,
  deleteAccount,
  getAccountDeletionStatus,
} from "./accountDeletion";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
    status,
  });
}

test("rethrowKnownEngineLoginError maps account_deleted to AccountDeletedError", () => {
  const err = new EngineRemoteWorkflowError("Account deleted", {
    errorCode: "account_deleted",
    operation: "login",
    status: 403,
  });
  let caught: unknown;
  try {
    rethrowKnownEngineLoginError(err);
  } catch (thrown) {
    caught = thrown;
  }
  expect(caught).toBeInstanceOf(AccountDeletedError);
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).name).toBe("AccountDeletedError");
  expect((caught as Error).message).toBe("Account deleted");
});

test("getAccountDeletionStatus returns preflight status via shell session", async () => {
  const expected = {
    blockingSharedOrganizations: [],
    canDelete: true,
    defaultOrganizationId: "org-personal",
    isRootOperator: false,
    leavingSharedOrganizationIds: ["org-shared"],
    personalBilling: {
      canCancelDirectly: false,
      currentPeriodEndsAt: null,
      hasActiveNativeSubscription: false,
      status: "local" as const,
      subscriptionSource: null,
    },
    requiresTwoFactor: false,
  };
  globalThis.fetch = mock(async () =>
    jsonResponse(expected),
  ) as unknown as typeof fetch;

  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
  });
  tearleads.session.setContext({
    authToken: "token-1",
    isAuthenticated: true,
    userId: "user-1",
  });

  await expect(getAccountDeletionStatus(tearleads)).resolves.toEqual(expected);
  tearleads.dispose();
});

test("deleteAccount clears local session auth on success", async () => {
  const deletedBody = {
    deleted: true as const,
    deletedAt: "2026-05-01T12:00:00.000Z",
    disabledSharedOrganizationIds: ["org-shared"],
    personalOrganizationId: "org-personal",
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled: false,
  };
  let seenBody = "";
  globalThis.fetch = mock(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenBody = typeof init?.body === "string" ? init.body : "";
      return jsonResponse(deletedBody);
    },
  ) as unknown as typeof fetch;

  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
  });
  tearleads.session.setContext({
    authToken: "token-1",
    isAuthenticated: true,
    userId: "user-1",
  });

  const result = await deleteAccount(tearleads, {
    twoFactor: { code: "654321", method: "totp" },
  });

  expect(result).toEqual(deletedBody);
  expect(JSON.parse(seenBody)).toEqual({
    twoFactor: { code: "654321", method: "totp", rememberDevice: false },
  });
  expect(tearleads.session.isAuthenticated).toBe(false);
  expect(tearleads.session.authToken).toBeNull();
  tearleads.dispose();
});

test("deleteAccount throws typed AccountDeletionRequestError with organizationIds on 409", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse(
      {
        code: "sole_admin_shared_organization",
        error: "Sole admin of shared org",
        organizationIds: ["org-a"],
      },
      409,
    ),
  ) as unknown as typeof fetch;

  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
  });
  tearleads.session.setContext({
    authToken: "token-1",
    isAuthenticated: true,
    userId: "user-1",
  });

  let caught: unknown;
  try {
    await deleteAccount(tearleads);
  } catch (thrown) {
    caught = thrown;
  }

  expect(caught).toBeInstanceOf(AccountDeletionRequestError);
  const typed = caught as AccountDeletionRequestError;
  expect(typed.code).toBe("sole_admin_shared_organization");
  expect(typed.status).toBe(409);
  expect(typed.organizationIds).toEqual(["org-a"]);
  expect(tearleads.session.isAuthenticated).toBe(true);
  tearleads.dispose();
});

test("engine deleteAccount stops Rust engine sync on same identity, and does not log out a newly switched identity mid-request", async () => {
  const deletedBody = {
    deleted: true as const,
    deletedAt: "2026-05-01T12:00:00.000Z",
    disabledSharedOrganizationIds: [],
    personalOrganizationId: "org-personal",
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled: false,
  };
  const dispatched: unknown[] = [];
  const client = {
    dispatch: mock(async (command: unknown) => {
      dispatched.push(command);
      return { kind: "ok" };
    }),
  } as unknown as EngineClient;

  // (a) Same identity stays active across request -> logs out session & engine.
  globalThis.fetch = mock(async () =>
    jsonResponse(deletedBody),
  ) as unknown as typeof fetch;
  const sameShell = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
  });
  sameShell.session.setContext({
    authToken: "token-a",
    isAuthenticated: true,
    userId: "user-a",
  });
  await deleteAccountViaEngine(sameShell, undefined, { client });
  expect(sameShell.session.isAuthenticated).toBe(false);
  expect(dispatched).toEqual([{ method: "syncLogout", revokeSession: false }]);
  sameShell.dispose();

  // (b) Identity switches mid-request right before deleteAccount resolves ->
  // new identity stays signed in and engine is NOT stopped.
  dispatched.length = 0;
  const switchedShell = createEngineRuntimeShell({
    apiBaseUrl: "https://api.example.test",
    blobStoreFactory: createMemoryBlobStore,
  });
  switchedShell.session.setContext({
    authToken: "token-a",
    isAuthenticated: true,
    userId: "user-a",
  });
  const pending = Promise.withResolvers<typeof deletedBody>();
  const switchedTearleads = {
    identity: switchedShell.identity,
    session: Object.assign(Object.create(switchedShell.session), {
      deleteAccount: () => pending.promise,
    }),
  };

  const deletionPromise = deleteAccountViaEngine(switchedTearleads, undefined, {
    client,
  });
  // Switch to another identity and sign in while DELETE /auth/account is in flight.
  await switchedShell.identity.setKeyPairs({
    encapsulationKeyPair: null,
    signingFingerprint: "b".repeat(64),
    signingKeyPair: null,
  });
  switchedShell.session.setContext({
    authToken: "token-b",
    isAuthenticated: true,
    userId: "user-b",
  });

  pending.resolve(deletedBody);
  await deletionPromise;

  expect(switchedShell.session.isAuthenticated).toBe(true);
  expect(switchedShell.session.authToken).toBe("token-b");
  expect(switchedShell.session.userId).toBe("user-b");
  expect(dispatched).toEqual([]);
  switchedShell.dispose();
});
