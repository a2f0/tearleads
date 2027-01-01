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

export interface RouteBoundaryRequestCase {
  readonly body?: string;
  readonly method: string;
  readonly path: string;
}

export async function expectRouteBoundaryErrors(
  route: {
    readonly request: (
      path: string,
      init?: RequestInit,
    ) => Response | Promise<Response>;
  },
  cases: readonly RouteBoundaryRequestCase[],
  expected: { readonly error: string; readonly status: number },
): Promise<void> {
  for (const entry of cases) {
    const response = await route.request(entry.path, {
      ...(entry.body === undefined
        ? {}
        : {
            body: entry.body,
            headers: { "Content-Type": "application/json" },
          }),
      method: entry.method,
    });
    expect(response.status).toBe(expected.status);
    expect(await response.json()).toEqual({ error: expected.error });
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
