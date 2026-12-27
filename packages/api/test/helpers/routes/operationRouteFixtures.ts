import { expect } from "bun:test";
import { operationRoutePath } from "@tearleads/validators/operation";
import type { Hono } from "hono";
import type { SessionEnv } from "../../../src/middleware/session";

type RouteOperation = Parameters<typeof operationRoutePath>[0] & {
  readonly method: string;
};

export function expectRoutesRegisterOperations(
  entries: ReadonlyArray<{
    readonly operation: RouteOperation;
    readonly route: Hono<SessionEnv>;
  }>,
): void {
  for (const { operation, route } of entries) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
}

export async function expectRoutesRejectUnauthenticated(
  requests: ReadonlyArray<{
    readonly init?: RequestInit | undefined;
    readonly path: string;
    readonly route: Hono<SessionEnv>;
  }>,
): Promise<void> {
  for (const request of requests) {
    const response = await request.route.request(request.path, request.init);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
}
