import { expect, test } from "bun:test";
import {
  createContainerWithMetadataDocumentOperation,
  deleteContainerOperation,
  moveContainerOperation,
  operationRoutePath,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
  signedDeleteContainerOperation,
} from "@tearleads/validators/operation";
import { Hono, type MiddlewareHandler } from "hono";
import type { SessionEnv } from "../middleware/session";
import type { ApiServiceRuntime } from "../services/runtime";
import { createContainerDeleteRoute } from "./containers/delete";
import { createContainerMutationsRoute } from "./containers/mutations";

const deletions = [
  deleteContainerOperation,
  signedDeleteContainerOperation,
] as const;
const containerOperations = [
  ...deletions,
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

  for (const operation of containerOperations) {
    expect(
      route.routes.some(
        ({ method, path }) =>
          method === operation.method && path === operationRoutePath(operation),
      ),
    ).toBe(true);
  }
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
  for (const response of [
    await send(route, "not-a-container/share", shareContainerOperation),
    await send(route, "not-a-container/delete", signedDeleteContainerOperation),
  ]) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});

test("container mutations reject invalid bodies at the HTTP boundary", async () => {
  const route = createRoute((_c, next) => next());
  const create = createContainerWithMetadataDocumentOperation;
  for (const response of [
    await send(route, "with-metadata-document", create),
    await send(route, "container-1/share", shareContainerOperation),
    await send(route, "container-1/delete", signedDeleteContainerOperation),
    // Malformed JSON gets a JSON answer, too.
    await send(route, "with-metadata-document", create, "{"),
  ]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request" });
  }
});
