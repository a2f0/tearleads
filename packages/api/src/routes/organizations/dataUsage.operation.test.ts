import { test } from "bun:test";
import { getOrganizationDataUsageOperation } from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import {
  expectRouteBoundaryErrors,
  expectRoutesRegisterOperations,
} from "../../../test/helpers/routes/operationRouteFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createOrganizationDataUsageRoute } from "./dataUsage";

function createTestRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createOrganizationDataUsageRoute({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

const INVALID_DATA_USAGE_CASES = [
  {
    method: getOrganizationDataUsageOperation.method,
    path: "/organizations/invalid/data-usage",
  },
] as const;

test("organization data usage route is registered from the shared operation", () => {
  expectRoutesRegisterOperations([
    {
      operation: getOrganizationDataUsageOperation,
      route: createTestRoute((_c, next) => next()),
    },
  ]);
});

test("organization data usage authenticates before validating path parameters", async () => {
  await expectRouteBoundaryErrors(
    createTestRoute(async (c) => c.json({ error: "Unauthorized" }, 401)),
    INVALID_DATA_USAGE_CASES,
    { error: "Unauthorized", status: 401 },
  );
});

test("organization data usage rejects invalid path parameters at the HTTP boundary", async () => {
  await expectRouteBoundaryErrors(
    createTestRoute((_c, next) => next()),
    INVALID_DATA_USAGE_CASES,
    { error: "Invalid organizationId", status: 400 },
  );
});
