import { expect, test } from "bun:test";
import {
  operationRoutePath,
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import type { SessionEnv } from "../middleware/session";
import type { ApiServiceRuntime } from "../services/runtime";
import { createContainerWriterProjectionRoute } from "./containers/writerProjection";
import { createDocumentWriterProjectionRoute } from "./documents/writerProjection";

const runtime = {} as ApiServiceRuntime;

test("writer projection routes register from shared operations", () => {
  const requireAuth: MiddlewareHandler<SessionEnv> = (_c, next) => next();
  const routes = [
    {
      operation: queryContainerWriterProjectionsOperation,
      route: createContainerWriterProjectionRoute({ requireAuth, runtime }),
    },
    {
      operation: queryDocumentWriterProjectionsOperation,
      route: createDocumentWriterProjectionRoute({ requireAuth, runtime }),
    },
  ];

  for (const { operation, route } of routes) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
});

test("writer projection routes authenticate before boundary parsing", async () => {
  const requireAuth: MiddlewareHandler<SessionEnv> = async (c) =>
    c.json({ error: "Unauthorized" }, 401);
  const routes = [
    {
      path: "/containers/writer-projections/query",
      route: createContainerWriterProjectionRoute({ requireAuth, runtime }),
    },
    {
      path: "/documents/writer-projections/query",
      route: createDocumentWriterProjectionRoute({ requireAuth, runtime }),
    },
  ];

  for (const { path, route } of routes) {
    const response = await route.request(path, {
      body: "{}",
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});
