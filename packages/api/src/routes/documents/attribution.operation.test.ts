import { test } from "bun:test";
import {
  getDocumentAttributionOperation,
  listDocumentAttributionRangesOperation,
} from "@tearleads/validators/operation";
import {
  assertRouteJsonResponses,
  assertRouteOperationsRegistered,
  createRouteWithStubRuntime,
  passThroughRouteAuth,
  unauthorizedRouteAuth,
} from "../../../test/helpers/documents/routeFixtures";
import { createDocumentAttributionRoute } from "./attribution";

test("document attribution routes register from shared operations", () => {
  const route = createRouteWithStubRuntime(
    createDocumentAttributionRoute,
    passThroughRouteAuth,
  );
  assertRouteOperationsRegistered(route, [
    getDocumentAttributionOperation,
    listDocumentAttributionRangesOperation,
  ]);
});

test("document attribution authenticates before boundary parsing", async () => {
  const route = createRouteWithStubRuntime(
    createDocumentAttributionRoute,
    unauthorizedRouteAuth,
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
