import { expect, spyOn } from "bun:test";
import { ApiClient } from "@tearleads/api-client";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documents,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
  QueryDocumentPullsRequest,
} from "@tearleads/validators/request";
import { and, eq } from "drizzle-orm";
import type { Logger } from "drizzle-orm/logger";
import type { MiddlewareHandler } from "hono";
import type { SessionEnv } from "../../../src/middleware/session";
import { routeApp } from "../../../src/routeApp";
import type { ApiServiceRuntime } from "../../../src/services/runtime";
import { withMetadataDocumentForCreate } from "../containers/containerCreateRequests";
import { buildChildCreateRequest } from "../containers/containerMutationArtifactKit";
import { postJson } from "../containers/containerMutationRoutes";
import type { StoredRootFixture } from "../keyingWriterProjectionKit";

export type ContainerRouteOperation = "rekey" | "revoke" | "share";
export type DocumentRouteOperation = "link" | "purge" | "sync" | "unlink";

type RequestApp = Pick<typeof routeApp, "request">;

function postAuthedJson(
  token: string,
  path: string,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      body: JSON.stringify(request),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
}

export function getAuthedRoute(
  token: string,
  path: string,
  app: RequestApp = routeApp,
): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      headers: { Authorization: `Bearer ${token}` },
      method: "GET",
    }),
  );
}

export function postContainerRoute(
  token: string,
  containerId: string,
  operation: ContainerRouteOperation,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<Response> {
  return postAuthedJson(
    token,
    `/containers/${containerId}/${operation}`,
    request,
    app,
  );
}

export function postDocumentCreate(
  token: string,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<Response> {
  return postAuthedJson(token, "/documents", request, app);
}

export function postDocumentRoute(
  token: string,
  documentId: string,
  operation: DocumentRouteOperation,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<Response> {
  return postAuthedJson(
    token,
    `/documents/${documentId}/${operation}`,
    request,
    app,
  );
}

export async function postDocumentRouteJson(
  token: string,
  documentId: string,
  operation: DocumentRouteOperation,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<{ readonly body: unknown; readonly status: number }> {
  const response = await postDocumentRoute(
    token,
    documentId,
    operation,
    request,
    app,
  );
  return { body: await response.json(), status: response.status };
}

export function postDocumentPullsQuery(
  token: string,
  request: QueryDocumentPullsRequest,
  app: RequestApp = routeApp,
): Promise<Response> {
  return postAuthedJson(token, "/documents/pulls/query", request, app);
}

export async function postChildContainerWithMetadataDocument(input: {
  readonly container?: ContainerMutationRequest;
  readonly containerId?: string;
  readonly metadataDocumentId?: string;
  readonly owner: TestUser;
  readonly parent?: AccessManifestBundleWire;
  readonly parentContainerPath?: readonly AccessManifestBundleWire[];
  readonly root: StoredRootFixture;
}): Promise<Response> {
  const container =
    input.container ??
    (await buildChildCreateRequest({
      ...(input.containerId === undefined
        ? {}
        : { containerId: input.containerId }),
      ...(input.metadataDocumentId === undefined
        ? {}
        : { metadataDocumentId: input.metadataDocumentId }),
      root: input.root,
      signer: input.owner,
    }));
  const payload = await withMetadataDocumentForCreate({
    container,
    parent: input.parent ?? input.root.bundle,
    ...(input.parentContainerPath === undefined
      ? {}
      : { parentContainerPath: input.parentContainerPath }),
    signer: input.owner,
  });
  return postJson({
    path: "/containers/with-metadata-document",
    request: payload,
    token: input.owner.token,
  });
}

export async function countDatabaseStatements<T>(
  work: () => Promise<T>,
): Promise<{ readonly result: T; readonly statements: number }> {
  const counter = { statements: 0 };
  const result = await withDatabaseStatementCounter(counter, work);
  return { result, statements: counter.statements };
}

export function spyDrizzleQueries(
  onQuery: (sql: string, params: unknown[]) => void,
): { readonly restore: () => void } {
  const session: unknown = Reflect.get(db, "session");
  const logger = Reflect.get(Object(session), "logger") as Logger;
  const logQuery = logger.logQuery.bind(logger);
  const spy = spyOn(logger, "logQuery").mockImplementation((sql, params) => {
    logQuery(sql, params);
    onQuery(sql, params);
  });
  return { restore: () => spy.mockRestore() };
}

export function assertRouteOperationsRegistered(
  route: {
    readonly routes: readonly {
      readonly method: string;
      readonly path: string;
    }[];
  },
  operations: readonly Pick<HttpOperation, "method" | "path">[],
): void {
  for (const operation of operations) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
}

export async function assertRouteJsonResponses(
  route: RequestApp,
  requests: readonly {
    readonly body?: string;
    readonly expectedBody: Record<string, unknown>;
    readonly expectedStatus: number;
    readonly headers?: Record<string, string>;
    readonly method: string;
    readonly path: string;
  }[],
): Promise<void> {
  for (const entry of requests) {
    const response = await route.request(entry.path, {
      ...(entry.body === undefined ? {} : { body: entry.body }),
      ...(entry.headers === undefined ? {} : { headers: entry.headers }),
      method: entry.method,
    });
    expect(response.status).toBe(entry.expectedStatus);
    expect(await response.json()).toEqual(entry.expectedBody);
  }
}

export const passThroughRouteAuth: MiddlewareHandler<SessionEnv> = (_c, next) =>
  next();

export const unauthorizedRouteAuth: MiddlewareHandler<SessionEnv> = async (c) =>
  c.json({ error: "Unauthorized" }, 401);

export function createRouteWithStubRuntime<TRoute>(
  factory: (deps: {
    readonly requireAuth: MiddlewareHandler<SessionEnv>;
    readonly runtime: ApiServiceRuntime;
  }) => TRoute,
  requireAuth: MiddlewareHandler<SessionEnv>,
): TRoute {
  return factory({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

export async function listStoredDocumentUpdateIds(
  documentId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: documentUpdates.id })
    .from(documentUpdates)
    .where(eq(documentUpdates.documentId, documentId));
  return rows.map((row) => row.id);
}

export async function expectStoredUpdateAbsent(
  updateId: string,
): Promise<void> {
  const rows = await db
    .select({ id: documentUpdates.id })
    .from(documentUpdates)
    .where(eq(documentUpdates.id, updateId));
  expect(rows).toHaveLength(0);
}

export async function expectDocumentRowAbsent(
  documentId: string,
): Promise<void> {
  const rows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(eq(documents.id, documentId));
  expect(rows).toEqual([]);
}

export async function withRouteApiClient<T>(
  token: string,
  work: (client: ApiClient, origin: string) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => routeApp.fetch(request),
  });
  const client = new ApiClient(server.url.origin);
  client.setAuthToken(token);
  try {
    return await work(client, server.url.origin);
  } finally {
    await server.stop(true);
  }
}

export async function readStoredAccessManifestHeadHash(
  objectKind: "blob" | "container" | "document",
  objectId: string,
): Promise<string | undefined> {
  const [head] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, objectKind),
        eq(accessManifestHeads.objectId, objectId),
      ),
    );
  return head?.manifestHash;
}
