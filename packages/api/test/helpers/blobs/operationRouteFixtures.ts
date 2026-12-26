import { expect } from "bun:test";
import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import type { SessionEnv } from "../../../src/middleware/session";
import type { ApiServiceRuntime } from "../../../src/services/runtime";

export type BlobOperationRoute = {
  readonly request: (
    path: string,
    init?: RequestInit,
  ) => Response | Promise<Response>;
  readonly routes: readonly {
    readonly method: string;
    readonly path: string;
  }[];
};

type BlobOperationRouteFactory<TRoute extends BlobOperationRoute> = (deps: {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}) => TRoute;

export interface BoundaryRequestCase {
  readonly body?: string;
  readonly method: string;
  readonly path: string;
}

export function buildBlobOperationRoute<TRoute extends BlobOperationRoute>(
  factory: BlobOperationRouteFactory<TRoute>,
  mode: "allow" | "unauthorized",
): TRoute {
  const requireAuth: MiddlewareHandler<SessionEnv> =
    mode === "allow"
      ? (_c, next) => next()
      : async (c) => c.json({ error: "Unauthorized" }, 401);
  return factory({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

export function expectRegisteredBlobOperations(
  route: BlobOperationRoute,
  operations: readonly Pick<HttpOperation, "method" | "path">[],
): void {
  const registered = [
    ...new Set(route.routes.map((entry) => `${entry.method} ${entry.path}`)),
  ];
  for (const operation of operations) {
    expect(registered).toContain(
      `${operation.method} ${operationRoutePath(operation)}`,
    );
  }
}

export async function expectRouteBoundaryErrors<
  TRoute extends BlobOperationRoute,
>(
  factory: BlobOperationRouteFactory<TRoute>,
  mode: "allow" | "unauthorized",
  cases: readonly BoundaryRequestCase[],
  expected: { readonly error: string; readonly status: number },
): Promise<void> {
  const route = buildBlobOperationRoute(factory, mode);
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
