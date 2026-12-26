import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { VerifiedContainerKekState } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  type DocumentSyncResponse,
  type DocumentWriterProjectionResponse,
  isDocumentSyncResponse,
  isDocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { getCurrentContainerKeyEpoch } from "../../../src/access/read/containerKekStore";
import { postJson } from "../containerMutationRoutes";
import type { BuiltContainerRekeyMutation } from "../containerRekey";
import type { CreatedDocumentFixture } from "../documentAcknowledgementFixture";
import { createSignedDocumentSyncRequest } from "../documentUpdateRequests";
import {
  createDocumentRequest,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { getWriterProjection, postDocumentSync } from "../staleBundleHealKit";

export function postCreateDocument(
  owner: Pick<TestUser, "token">,
  request: unknown,
): Promise<Response> {
  return postJson({ path: "/documents", request, token: owner.token });
}

export function postContainerRekey(
  owner: Pick<TestUser, "token">,
  containerId: string,
  request: unknown,
): Promise<Response> {
  return postJson({
    path: `/containers/${containerId}/rekey`,
    request,
    token: owner.token,
  });
}

export function postReadOnlyDocumentSync(
  actor: Pick<TestUser, "token">,
  documentId: string,
  target: {
    readonly contentKeyEpoch: number;
    readonly manifestHash: string;
    readonly targetHash: string;
  },
): Promise<Response> {
  return postDocumentSync(actor as TestUser, documentId, {
    contentKeyEpoch: target.contentKeyEpoch,
    expectedLinkSetManifestHash: target.manifestHash,
    expectedTargetHash: target.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  } satisfies DocumentSyncRequest);
}

export async function expectDocumentSyncResponse(
  response: Response,
): Promise<DocumentSyncResponse> {
  expect(response.status, await response.clone().text()).toBe(200);
  const body: unknown = await response.json();
  expect(isDocumentSyncResponse(body)).toBe(true);
  return body as DocumentSyncResponse;
}

export async function expectServedWriterProjection(
  owner: TestUser,
  documentId: string,
): Promise<DocumentWriterProjectionResponse> {
  const { response, projection } = await getWriterProjection(owner, documentId);
  expect(response.status).toBe(200);
  expect(isDocumentWriterProjectionResponse(projection)).toBe(true);
  return projection as DocumentWriterProjectionResponse;
}

export async function commitSignedDocumentUpdate(input: {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}) {
  const sync = await createSignedDocumentSyncRequest(input);
  const response = await postDocumentSync(
    input.owner,
    input.created.id,
    sync.request,
  );
  expect(response.status).toBe(200);
  return { ...sync, response };
}

export async function prepareDocumentCreateWithInlineRootRekeys(input: {
  readonly owner: TestUser;
  readonly rekeys: readonly BuiltContainerRekeyMutation[];
  readonly root: StoredRootFixture;
}) {
  const lastRekey = input.rekeys.at(-1);
  if (!lastRekey) {
    throw new Error("Expected at least one inline root rekey");
  }
  const request = await createDocumentRequest({
    owner: input.owner,
    root: {
      bundle: lastRekey.bundle,
      kekState: lastRekey.kekState,
      principalPolicies: input.root.principalPolicies,
    },
  });
  request.containerRekeys = input.rekeys.map((rekey) => rekey.request);
  return request;
}

export async function expectCurrentContainerKeyEpochId(
  containerId: string,
  expectedEpochId: string,
): Promise<void> {
  const currentEpoch = await getCurrentContainerKeyEpoch(containerId, db);
  expect(currentEpoch?.id).toBe(expectedEpochId);
}

export function expectIntegrityConflictItem(item: unknown): void {
  expect(item).toMatchObject({
    failure: expect.objectContaining({
      error: expect.stringContaining("failed integrity verification"),
      status: 409,
    }),
  });
}

export function buildHealedDocumentSyncRequest(input: {
  readonly contentKeyBundle: CreatedDocumentFixture["contentKeyBundle"];
  readonly contentKeyCommitment?: string | undefined;
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly revokedKek: VerifiedContainerKekState;
  readonly revokedManifest: AccessManifestBundleWire;
}) {
  return createSignedDocumentSyncRequest({
    contentKeyBundle: input.contentKeyBundle,
    ...(input.contentKeyCommitment !== undefined
      ? { contentKeyCommitment: input.contentKeyCommitment }
      : {}),
    created: input.created,
    includeContentKeyBundle: true,
    owner: input.owner,
    root: { bundle: input.revokedManifest, kekState: input.revokedKek },
  });
}
