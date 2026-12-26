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
  DocumentCreateRequest,
  QueryDocumentPullsRequest,
} from "@tearleads/validators/request";
import type { Logger } from "drizzle-orm/logger";
import { routeApp } from "../../../src/routeApp";
import { withMetadataDocumentForCreate } from "../containerCreateRequests";
import { buildChildCreateRequest } from "../containerMutationArtifactKit";
import type { CreatedDocumentFixture } from "../documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "../documentUpdateRequests";
import {
  createDocumentRequest,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";

export type DocumentRouteOperation = "link" | "sync" | "unlink";

type RequestApp = Pick<typeof routeApp, "request">;

export function postDocumentRoute(
  token: string,
  documentId: string,
  operation: DocumentRouteOperation,
  request: unknown,
  app: RequestApp = routeApp,
): Promise<Response> {
  return Promise.resolve(
    app.request(`/documents/${documentId}/${operation}`, {
      body: JSON.stringify(request),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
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
  return Promise.resolve(
    app.request("/documents/pulls/query", {
      body: JSON.stringify(request),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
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
  return routeApp.request("/containers/with-metadata-document", {
    body: JSON.stringify(payload),
    headers: {
      Authorization: `Bearer ${input.owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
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

export async function createSeededDocumentRequest(input: {
  readonly contentKeyCommitment?: string;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly signedTargetHash?: string;
}): Promise<{
  readonly documentId: string;
  readonly request: DocumentCreateRequest;
  readonly updateId: string;
}> {
  const create = await createDocumentRequest({
    owner: input.owner,
    root: input.root,
  });
  const documentId = String(Reflect.get(create.event, "objectId"));
  const planned = {
    accessManifest: { state: create.event },
    contentKeyBundle: create.contentKeyBundle,
    id: documentId,
  } as unknown as CreatedDocumentFixture;
  const { request: seed, updateId } = await createSignedDocumentSyncRequest({
    ...(input.contentKeyCommitment === undefined
      ? {}
      : { contentKeyCommitment: input.contentKeyCommitment }),
    created: planned,
    owner: input.owner,
    root: input.root,
    ...(input.signedTargetHash === undefined
      ? {}
      : {
          contentKeyBundle: {
            ...planned.contentKeyBundle,
            targetHash: input.signedTargetHash,
          },
        }),
  });
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");
  return {
    documentId,
    request: { ...create, initialSync: { outgoingUpdates: [update] } },
    updateId,
  };
}

export function buildMalformedContentKeyEnvelopes<
  T extends {
    readonly wrappedKey: string;
    readonly wrappingMetadata: Record<string, unknown>;
  },
>(
  kind: "Blob" | "Document",
  target: T,
): ReadonlyArray<{ readonly envelope: T; readonly expected: string }> {
  return [
    {
      envelope: { ...target, wrappingMetadata: { suite: "test-wrap" } },
      expected: `${kind} content-key target metadata must contain exactly`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, suite: "test-wrap" },
      },
      expected: `${kind} content-key target uses an unknown suite`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, kemCipherText: "AA==" },
      },
      expected: `${kind} content-key target KEM ciphertext has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: "AA==" },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: `${target.wrappedKey}\n` },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
  ];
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
