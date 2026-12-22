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

const containerOperations = [
  createContainerWithMetadataDocumentOperation,
  deleteContainerOperation,
  moveContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
  signedDeleteContainerOperation,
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

test("container mutations authenticate before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  for (const [path, { method }] of [
    ["share", shareContainerOperation],
    ["delete", signedDeleteContainerOperation],
  ] as const) {
    const response = await route.request(
      `/containers/not-a-container/${path}`,
      {
        body: "{}",
        headers: { "Content-Type": "application/json" },
        method,
      },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});

test("container mutations reject invalid bodies at the HTTP boundary", async () => {
  const route = createRoute((_c, next) => next());
  const requests = [
    route.request("/containers/with-metadata-document", {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: createContainerWithMetadataDocumentOperation.method,
    }),
    route.request("/containers/container-1/share", {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: shareContainerOperation.method,
    }),
    route.request("/containers/container-1/delete", {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: signedDeleteContainerOperation.method,
    }),
  ];

  for (const request of requests) {
    const response = await request;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request" });
  }
});

test("container mutations return JSON for malformed request bodies", async () => {
  const route = createRoute((_c, next) => next());
  const response = await route.request("/containers/with-metadata-document", {
    body: "{",
    headers: { "Content-Type": "application/json" },
    method: createContainerWithMetadataDocumentOperation.method,
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid request" });
});
