import { expect, spyOn } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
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
import type { Logger } from "drizzle-orm/logger";
import { routeApp } from "../../../src/routeApp";
import { withMetadataDocumentForCreate } from "../containerCreateRequests";
import { buildChildCreateRequest } from "../containerMutationArtifactKit";
import { postJson } from "../containerMutationRoutes";
import type { StoredRootFixture } from "../keyingWriterProjectionKit";

export type DocumentRouteOperation = "link" | "sync" | "unlink";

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
