import { expect, test } from "bun:test";
import {
  getMultipartBlobStageOperation,
  initiateMultipartBlobStageOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createMultipartBlobStageRoute } from "./multipartStage";

function createRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createMultipartBlobStageRoute({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

test("multipart control routes register from shared operations", () => {
  const route = createRoute((_c, next) => next());

  for (const operation of [
    initiateMultipartBlobStageOperation,
    getMultipartBlobStageOperation,
  ]) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
  // An attachment bind completes a stage, and parts go directly to object storage.
  expect(
    route.routes.some(
      ({ path }) => path.endsWith("/complete") || path.endsWith("/bytes"),
    ),
  ).toBe(false);
});

test("multipart control routes authenticate before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  const responses = await Promise.all([
    route.request("/blobs/stages/multipart", {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: initiateMultipartBlobStageOperation.method,
    }),
    route.request("/blobs/stages/multipart/invalid", {
      method: getMultipartBlobStageOperation.method,
    }),
  ]);

  for (const response of responses) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});

test("multipart control routes reject invalid inputs at the boundary", async () => {
  const route = createRoute((_c, next) => next());
  const initiate = await route.request("/blobs/stages/multipart", {
    body: "{}",
    headers: { "Content-Type": "application/json" },
    method: initiateMultipartBlobStageOperation.method,
  });
  const status = await route.request("/blobs/stages/multipart/invalid", {
    method: getMultipartBlobStageOperation.method,
  });

  for (const response of [initiate, status]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid request" });
  }
});

test("multipart initiation returns JSON for malformed request bodies", async () => {
  const route = createRoute((_c, next) => next());
  const response = await route.request("/blobs/stages/multipart", {
    body: "{",
    headers: { "Content-Type": "application/json" },
    method: initiateMultipartBlobStageOperation.method,
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid request" });
});
