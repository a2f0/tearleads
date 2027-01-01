import { test } from "bun:test";
import {
  createOrganizationGroupOperation,
  deleteOrganizationGroupOperation,
  updateOrganizationProfileOperation,
  updateOrganizationRosterEntryOperation,
  updateOrganizationRosterTwoFactorOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import {
  expectRouteBoundaryErrors,
  expectRoutesRegisterOperations,
} from "../../../test/helpers/routes/operationRouteFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createOrganizationMutationsRoute } from "./mutations";
import { createOrganizationProfileRoute } from "./profile";
import { createOrganizationRosterRoute } from "./roster";

const organizationId = "11111111-1111-4111-8111-111111111111";
const userId = "33333333-3333-4333-8333-333333333333";

function createRoutes(requireAuth: MiddlewareHandler<SessionEnv>) {
  const deps = { requireAuth, runtime: {} as ApiServiceRuntime };
  return {
    mutations: createOrganizationMutationsRoute(deps),
    profile: createOrganizationProfileRoute(deps),
    roster: createOrganizationRosterRoute({
      ...deps,
      sessions: {
        destroyUserSession: async () => false,
        listUserSessions: async () => [],
      },
    }),
  };
}

test("organization management routes register from shared operations", () => {
  const routes = createRoutes((_c, next) => next());
  expectRoutesRegisterOperations([
    { operation: createOrganizationGroupOperation, route: routes.mutations },
    { operation: deleteOrganizationGroupOperation, route: routes.mutations },
    { operation: updateOrganizationProfileOperation, route: routes.profile },
    { operation: updateOrganizationRosterEntryOperation, route: routes.roster },
    {
      operation: updateOrganizationRosterTwoFactorOperation,
      route: routes.roster,
    },
  ]);
});

test("organization management authenticates before boundary validation", async () => {
  const routes = createRoutes(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  await expectRouteBoundaryErrors(
    routes.mutations,
    [
      {
        body: "{}",
        method: createOrganizationGroupOperation.method,
        path: "/organizations/invalid/groups",
      },
    ],
    { error: "Unauthorized", status: 401 },
  );
});

test("organization management rejects invalid bodies at the HTTP boundary", async () => {
  const routes = createRoutes((_c, next) => next());
  for (const [route, method, path] of [
    [
      routes.mutations,
      createOrganizationGroupOperation.method,
      `/organizations/${organizationId}/groups`,
    ],
    [
      routes.profile,
      updateOrganizationProfileOperation.method,
      `/organizations/${organizationId}/profile`,
    ],
    [
      routes.roster,
      updateOrganizationRosterEntryOperation.method,
      `/organizations/${organizationId}/roster/${userId}`,
    ],
  ] as const) {
    await expectRouteBoundaryErrors(route, [{ body: "{}", method, path }], {
      error: "Invalid request",
      status: 400,
    });
  }
});

test("organization management rejects invalid path parameters at the HTTP boundary", async () => {
  const routes = createRoutes((_c, next) => next());
  await expectRouteBoundaryErrors(
    routes.mutations,
    [
      {
        method: deleteOrganizationGroupOperation.method,
        path: `/organizations/${organizationId}/groups/invalid`,
      },
    ],
    { error: "Invalid organization group route", status: 400 },
  );
  await expectRouteBoundaryErrors(
    routes.profile,
    [
      {
        body: JSON.stringify({ profileDocumentId: null }),
        method: updateOrganizationProfileOperation.method,
        path: "/organizations/invalid/profile",
      },
    ],
    { error: "Invalid organizationId", status: 400 },
  );
  await expectRouteBoundaryErrors(
    routes.roster,
    [
      {
        body: JSON.stringify({ profileDocumentId: null }),
        method: updateOrganizationRosterEntryOperation.method,
        path: `/organizations/${organizationId}/roster/invalid`,
      },
    ],
    { error: "Invalid roster route", status: 400 },
  );
});

test("organization management returns JSON for malformed request bodies", async () => {
  const routes = createRoutes((_c, next) => next());
  await expectRouteBoundaryErrors(
    routes.profile,
    [
      {
        body: "{",
        method: updateOrganizationProfileOperation.method,
        path: `/organizations/${organizationId}/profile`,
      },
    ],
    { error: "Invalid request", status: 400 },
  );
});
