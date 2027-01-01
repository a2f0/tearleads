import { expect, test } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalMemberEnvelopesOperation,
  getPrincipalPolicyOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import { expectJsonErrorResponse } from "../../../test/helpers/principals/principalRouteFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createPrincipalPolicyRoute } from "./policy";

const organizationId = "22222222-2222-4222-8222-222222222222";
const principalId = "11111111-1111-4111-8111-111111111111";

function createRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createPrincipalPolicyRoute({
    publish: async () => undefined,
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

test("principal policy routes register from shared operations", () => {
  const route = createRoute((_c, next) => next());

  for (const operation of [
    getPrincipalPolicyOperation,
    getPrincipalMemberEnvelopesOperation,
    commitOrganizationGroupPolicyOperation,
  ]) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
});

test.each([
  {
    error: "Unauthorized",
    name: "principal policy routes authenticate before boundary validation",
    path: "/organizations/invalid/groups/invalid/policy-commit",
    requireAuth: (async (c) =>
      c.json({ error: "Unauthorized" }, 401)) as MiddlewareHandler<SessionEnv>,
    status: 401,
  },
  {
    error: "Invalid request",
    name: "group policy commit PUT preserves body-before-path validation",
    path: "/organizations/invalid/groups/invalid/policy-commit",
    requireAuth: ((_c, next) => next()) as MiddlewareHandler<SessionEnv>,
    status: 400,
  },
  {
    error: "Invalid request",
    name: "group policy commit PUT rejects invalid bodies at the boundary",
    path: `/organizations/${organizationId}/groups/${principalId}/policy-commit`,
    requireAuth: ((_c, next) => next()) as MiddlewareHandler<SessionEnv>,
    status: 400,
  },
])("$name", async ({ error, path, requireAuth, status }) => {
  const route = createRoute(requireAuth);
  await expectJsonErrorResponse(
    await route.request(path, {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: commitOrganizationGroupPolicyOperation.method,
    }),
    status,
    error,
  );
});

test("principal policy routes reject invalid path parameters at the boundary", async () => {
  const route = createRoute((_c, next) => next());
  await expectJsonErrorResponse(
    await route.request("/principals/team/invalid/policy", {
      method: getPrincipalPolicyOperation.method,
    }),
    400,
    "Invalid principal route",
  );
});
