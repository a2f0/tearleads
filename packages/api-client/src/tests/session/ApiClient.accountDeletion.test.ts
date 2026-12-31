import { afterEach, expect, mock, test } from "bun:test";
import { AccountDeletedError, ApiClient } from "../../index";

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

test("AccountDeletedError carries expected name and message", () => {
  const defaultError = new AccountDeletedError();
  expect(defaultError).toBeInstanceOf(Error);
  expect(defaultError.name).toBe("AccountDeletedError");
  expect(defaultError.message).toBe("This account has been deleted.");

  const customError = new AccountDeletedError("Account deleted");
  expect(customError.name).toBe("AccountDeletedError");
  expect(customError.message).toBe("Account deleted");
});

test("getAccountDeletionStatus parses preflight response", async () => {
  const statusBody = {
    blockingSharedOrganizations: [
      {
        hasActiveBilling: true,
        memberCount: 2,
        organizationId: "org-shared-1",
      },
    ],
    canDelete: false,
    defaultOrganizationId: "org-personal-1",
    isRootOperator: false,
    leavingSharedOrganizationIds: ["org-shared-2"],
    personalBilling: {
      canCancelDirectly: true,
      currentPeriodEndsAt: "2026-06-01T00:00:00.000Z",
      hasActiveNativeSubscription: false,
      status: "active" as const,
      subscriptionSource: "stripe" as const,
    },
    requiresTwoFactor: true,
  };
  let seenUrl = "";
  let seenMethod = "";
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenMethod = init?.method ?? "GET";
      return jsonResponse(statusBody);
    },
  ) as unknown as typeof fetch;

  const client = new ApiClient("https://api.example.test");
  client.setAuthToken("token-1");
  const status = await client.getAccountDeletionStatus();

  expect(seenUrl).toBe("https://api.example.test/auth/account/deletion-status");
  expect(seenMethod).toBe("GET");
  expect(status).toEqual(statusBody);
});

test("deleteAccount sends confirmation payload and decodes success response", async () => {
  const responseBody = {
    deleted: true as const,
    deletedAt: "2026-05-01T12:00:00.000Z",
    disabledSharedOrganizationIds: ["org-shared-2"],
    personalOrganizationId: "org-personal-1",
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled: true,
  };
  let seenMethod = "";
  let seenBody = "";
  globalThis.fetch = mock(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenMethod = init?.method ?? "";
      seenBody = typeof init?.body === "string" ? init.body : "";
      return jsonResponse(responseBody);
    },
  ) as unknown as typeof fetch;

  const client = new ApiClient("https://api.example.test");
  client.setAuthToken("token-1");
  const result = await client.deleteAccount({
    acknowledgeActiveNativeSubscription: true,
    twoFactor: { code: "123456", method: "totp", rememberDevice: false },
  });

  expect(seenMethod).toBe("DELETE");
  expect(JSON.parse(seenBody)).toEqual({
    acknowledgeActiveNativeSubscription: true,
    twoFactor: { code: "123456", method: "totp", rememberDevice: false },
  });
  expect(result).toEqual(responseBody);
});

test("deleteAccountResult preserves blockingOrganizationIds on 409 sole_admin_shared_organization", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse(
      {
        code: "sole_admin_shared_organization",
        error: "Sole admin of shared organization",
        organizationIds: ["org-1", "org-2"],
      },
      409,
    ),
  ) as unknown as typeof fetch;

  const client = new ApiClient("https://api.example.test");
  client.setAuthToken("token-1");
  const result = await client.deleteAccountResult({});

  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.status).toBe(409);
  expect(result.code).toBe("sole_admin_shared_organization");
  expect(result.blockingOrganizationIds).toEqual(["org-1", "org-2"]);
});

test("deleteAccountResult does not trigger session renewal on 401 two_factor_required", async () => {
  let renewCalls = 0;
  globalThis.fetch = mock(async () =>
    jsonResponse(
      {
        code: "two_factor_required",
        error: "Two-factor code required",
      },
      401,
    ),
  ) as unknown as typeof fetch;

  const client = new ApiClient("https://api.example.test");
  client.setAuthToken("token-1");
  client.setOnSessionExpired(() => {
    renewCalls += 1;
    return false;
  });
  const result = await client.deleteAccountResult({});

  expect(renewCalls).toBe(0);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.status).toBe(401);
  expect(result.code).toBe("two_factor_required");
});
