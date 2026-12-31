import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type {
  DocumentCreateRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  type DocumentSyncResponse,
  isDocumentCreateResponse,
  isDocumentSyncResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "../documents/documentAcknowledgementFixture";
import {
  postDocumentCreate,
  postDocumentRoute,
} from "../documents/routeFixtures";
import {
  createSignedDocumentSyncRequest,
  type DeclaredSpan,
} from "../documentUpdateRequests";
import {
  createDocumentRequest,
  registeredRoot,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";

export type RaceOutcome<T> =
  | { readonly kind: "fulfilled"; readonly value: T }
  | { readonly error: unknown; readonly kind: "rejected" };

export function settleRaceOutcome<T>(
  promise: Promise<T>,
  onSettled?: () => void,
): Promise<RaceOutcome<T>> {
  return promise.then(
    (value) => {
      onSettled?.();
      return { kind: "fulfilled" as const, value };
    },
    (error: unknown) => {
      onSettled?.();
      return { error, kind: "rejected" as const };
    },
  );
}

export async function createDocumentViaRoute(input?: {
  readonly owner?: TestUser;
  readonly root?: StoredRootFixture;
}): Promise<{
  readonly createRequest: DocumentCreateRequest;
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}> {
  const { owner, root } =
    input?.owner && input?.root
      ? { owner: input.owner, root: input.root }
      : await registeredRoot();
  const createRequest = await createDocumentRequest({ owner, root });
  const response = await postDocumentCreate(owner.token, createRequest);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  invariant(isDocumentCreateResponse(body), "expected created document");
  return {
    createRequest,
    created: withDocumentMutationArtifacts(createRequest, body),
    owner,
    root,
  };
}

export function createReadOnlySyncRequest(
  created: Pick<
    CreatedDocumentFixture,
    "contentKeyEpoch" | "manifestHash" | "targetHash"
  >,
): DocumentSyncRequest {
  return {
    contentKeyEpoch: created.contentKeyEpoch,
    expectedLinkSetManifestHash: created.manifestHash,
    expectedTargetHash: created.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  };
}

export async function postSignedSyncUpdate(input: {
  readonly created: CreatedDocumentFixture;
  readonly declaredSpan?: DeclaredSpan;
  readonly includeContentKeyBundle?: boolean;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<{
  readonly request: DocumentSyncRequest;
  readonly responseBody: DocumentSyncResponse;
  readonly updateId: string;
}> {
  const signed = await createSignedDocumentSyncRequest(input);
  const response = await postDocumentRoute(
    input.owner.token,
    input.created.id,
    "sync",
    signed.request,
  );
  expect(response.status).toBe(200);
  const responseBody: unknown = await response.json();
  invariant(
    isDocumentSyncResponse(responseBody),
    "expected document sync response",
  );
  return { ...signed, responseBody };
}
