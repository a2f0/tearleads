import { expect, test } from "bun:test";
import {
  claimNativeOrganizationSubscriptionOperation,
  getOrganizationBillingHistoryOperation,
  getOrganizationBillingManagementUrlOperation,
  getOrganizationBillingOperation,
  getOrganizationNativePurchaseEligibilityOperation,
  startOrganizationTrialOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import { createTestSessionAuthMiddleware } from "../../../test/helpers/billing/billingRouteFixtures";
import {
  expectRouteBoundaryErrors,
  expectRoutesRegisterOperations,
} from "../../../test/helpers/routes/operationRouteFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { OrganizationManagerError } from "../../workflows/organizations/errors";
import { createOrganizationBillingRoute } from "./organizationBilling";

const operations = [
  getOrganizationBillingOperation,
  getOrganizationBillingHistoryOperation,
  getOrganizationBillingManagementUrlOperation,
  getOrganizationNativePurchaseEligibilityOperation,
  claimNativeOrganizationSubscriptionOperation,
  startOrganizationTrialOperation,
] as const;

function createTestRoute(
  requireAuth: MiddlewareHandler<SessionEnv>,
  runtime: ApiServiceRuntime = {} as ApiServiceRuntime,
) {
  return createOrganizationBillingRoute({
    requireAuth,
    runtime,
  });
}

test("organization billing routes register from shared operations", () => {
  const route = createTestRoute((_c, next) => next());
  expectRoutesRegisterOperations(
    operations.map((operation) => ({ operation, route })),
  );
});

test("native purchase eligibility responses are never cacheable", async () => {
  const runtime = {
    db: {
      transaction: () =>
        Promise.reject(new OrganizationManagerError("Conflict", 409)),
    },
  } as unknown as ApiServiceRuntime;
  const response = await createTestRoute(
    createTestSessionAuthMiddleware("user-1"),
    runtime,
  ).request(
    "/organizations/11111111-1111-4111-8111-111111111111/billing/native/eligibility?store=play_store",
  );

  expect(response.status).toBe(409);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
});

test("native eligibility requires a recognized target store", async () => {
  const response = await createTestRoute(
    createTestSessionAuthMiddleware("user-1"),
  ).request(
    "/organizations/11111111-1111-4111-8111-111111111111/billing/native/eligibility?store=stripe",
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Invalid native subscription store",
  });
});

const SHARED_INVALID_ORG_REQUESTS = [
  { method: "GET", path: "/organizations/invalid/billing" },
  { method: "GET", path: "/organizations/invalid/billing/history" },
  { method: "GET", path: "/organizations/invalid/billing/management-url" },
  {
    method: "GET",
    path: "/organizations/invalid/billing/native/eligibility",
  },
  { method: "POST", path: "/organizations/invalid/billing/trial" },
] as const;

test("organization billing routes authenticate before path validation", async () => {
  await expectRouteBoundaryErrors(
    createTestRoute(async (c) => c.json({ error: "Unauthorized" }, 401)),
    [
      ...SHARED_INVALID_ORG_REQUESTS,
      {
        method: "POST",
        path: "/organizations/invalid/billing/native/invalid/claim",
      },
    ],
    { error: "Unauthorized", status: 401 },
  );
});

test("organization billing routes reject invalid organization ids at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createTestRoute((_c, next) => next()),
    [
      ...SHARED_INVALID_ORG_REQUESTS,
      {
        method: "POST",
        path: "/organizations/invalid/billing/native/play_store/claim",
      },
    ],
    { error: "Invalid organizationId", status: 400 },
  );
});

test("native claims preserve their store-specific validation response", async () => {
  await expectRouteBoundaryErrors(
    createTestRoute((_c, next) => next()),
    [
      {
        method: "POST",
        path: "/organizations/11111111-1111-4111-8111-111111111111/billing/native/stripe/claim",
      },
      {
        method: "POST",
        path: "/organizations/invalid/billing/native/stripe/claim",
      },
    ],
    { error: "Invalid native subscription store", status: 400 },
  );
});
