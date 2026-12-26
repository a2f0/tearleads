import { expect, test } from "bun:test";
import {
  createContainerWithMetadataDocumentOperation,
  deleteContainerOperation,
  moveContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
} from "@tearleads/validators/operation";
import { Hono, type MiddlewareHandler } from "hono";
import {
  expectRoutesRegisterOperations,
  expectRoutesRejectUnauthenticated,
} from "../../test/helpers/routes/operationRouteFixtures";
import type { SessionEnv } from "../middleware/session";
import type { ApiServiceRuntime } from "../services/runtime";
import { createContainerDeleteRoute } from "./containers/delete";
import { createContainerMutationsRoute } from "./containers/mutations";

const containerOperations = [
  deleteContainerOperation,
  createContainerWithMetadataDocumentOperation,
  moveContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
] as const;

function createRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  const deps = {
    publish: async () => {},
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  };
  return new Hono<SessionEnv>()
    .route("/", createContainerMutationsRoute(deps))
    .route("/", createContainerDeleteRoute(deps));
}

test("container mutation routes register from shared operations", () => {
  const route = createRoute((_c, next) => next());
  expectRoutesRegisterOperations(
    containerOperations.map((operation) => ({ operation, route })),
  );
});

/** Sends `body`, by default one without any field, to a route that takes JSON. */
function send(
  route: ReturnType<typeof createRoute>,
  path: string,
  { method }: { readonly method: string },
  body = "{}",
) {
  const headers = { "Content-Type": "application/json" };
  return route.request(`/containers/${path}`, { body, headers, method });
}

test("container mutations authenticate before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  const headers = { "Content-Type": "application/json" };
  await expectRoutesRejectUnauthenticated([
    {
      init: { body: "{}", headers, method: shareContainerOperation.method },
      path: "/containers/not-a-container/share",
      route,
    },
    {
      init: { body: "{}", headers, method: deleteContainerOperation.method },
      path: "/containers/not-a-container/delete",
      route,
    },
  ]);
});

test("container mutations reject invalid bodies at the HTTP boundary", async () => {
  const route = createRoute((_c, next) => next());
  const create = createContainerWithMetadataDocumentOperation;
  for (const response of [
    await send(route, "with-metadata-document", create),
    await send(route, "container-1/share", shareContainerOperation),
    await send(route, "container-1/delete", deleteContainerOperation),
    // Malformed JSON gets a JSON answer, too.
    await send(route, "with-metadata-document", create, "{"),
  ]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request" });
  }
});
