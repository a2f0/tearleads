import { test } from "bun:test";
import {
  getDocumentAttributionOperation,
  listDocumentAttributionRangesOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import {
  assertRouteJsonResponses,
  assertRouteOperationsRegistered,
} from "../../../test/helpers/documents/routeFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createDocumentAttributionRoute } from "./attribution";

function createRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createDocumentAttributionRoute({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

test("document attribution routes register from shared operations", () => {
  const route = createRoute((_c, next) => next());
  assertRouteOperationsRegistered(route, [
    getDocumentAttributionOperation,
    listDocumentAttributionRangesOperation,
  ]);
});

test("document attribution authenticates before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  await assertRouteJsonResponses(route, [
    {
      expectedBody: { error: "Unauthorized" },
      expectedStatus: 401,
      method: listDocumentAttributionRangesOperation.method,
      path: "/documents/document-1/attribution/ranges?limit=invalid",
    },
  ]);
});
