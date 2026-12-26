import { db } from "@tearleads/api-shared/postgres";
import {
  attachmentBindings,
  blobStages,
  blobs,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { type BlobEnvelopeV2Header, signWriteHeader } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import { bindBlobAttachment } from "../../../src/services/blobs/blobMutations";
import { initiateMultipartBlobStage } from "../../../src/services/blobs/multipartStage";
import { sha256Hex } from "../../../src/utils/sha256";
import { readWriteHeader } from "../../../src/workflows/blobs/mutations/records";
import { storageKeyForBlobStage } from "../../../src/workflows/blobs/storageKeys";
import {
  type DocumentVersionFixture,
  documentWithRoot,
} from "../attachmentDocumentVersionKit";
import {
  blobAttachmentTestRuntime,
  buildBind,
  stageBlob,
} from "../blobAttachmentKit";
import { createBlobEnvelopeFixture } from "../blobEnvelope";
import { isSignedMemoryStore } from "../blobObjectStore";
import { firstPartOf } from "../blobStageParts";
import { createFirstUpdateSyncRequest } from "../documentUpdateRequests";
import { getDefaultOrganizationId } from "../organizationMembership";

export function postAuthedRouteJson(
  token: string,
  path: string,
  body: unknown,
): Promise<Response> {
  return Promise.resolve(
    routeApp.request(path, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    }),
  );
}

export function bindAttachmentForSession(
  owner: TestUser,
  blobId: string,
  request: BlobAttachmentBindRequest,
  sessionId = "blob-service-test-session",
) {
  return bindBlobAttachment(blobAttachmentTestRuntime, {
    blobId,
    fingerprint: owner.fingerprint,
    request,
    sessionId,
    userId: owner.userId,
  });
}

export async function createStagedBindScenario(
  options: {
    readonly bytes?: Uint8Array<ArrayBuffer>;
    readonly contentKeyEpoch?: number;
    readonly overrides?: Partial<BlobEnvelopeV2Header>;
    readonly stageBlobId?: string;
  } = {},
) {
  const fixture = await documentWithRoot();
  const blobId = crypto.randomUUID();
  const stageOptions: Parameters<typeof stageBlob>[2] = {
    ...(options.bytes === undefined ? {} : { bytes: options.bytes }),
    ...(options.contentKeyEpoch === undefined
      ? {}
      : { contentKeyEpoch: options.contentKeyEpoch }),
    ...(options.overrides === undefined
      ? {}
      : { overrides: options.overrides }),
  };
  const stagedBlob = await stageBlob(
    fixture.owner,
    options.stageBlobId ?? blobId,
    stageOptions,
  );
  const { binding, request } = await buildBind({
    blobId,
    ...(options.contentKeyEpoch === undefined
      ? {}
      : { contentKeyEpoch: options.contentKeyEpoch }),
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
    stagedBlob,
  });
  return { ...fixture, binding, blobId, request, stagedBlob };
}

export async function withModifiedStagedWriteHeader(
  request: BlobAttachmentBindRequest,
  owner: TestUser,
  overrides: Partial<Omit<ReturnType<typeof readWriteHeader>, "signature">>,
  options: { readonly resign: boolean },
): Promise<BlobAttachmentBindRequest> {
  const staged = request.stagedBlob;
  if (!staged) {
    throw new Error("Expected staged write header");
  }
  const header = readWriteHeader(staged.writeHeader, "test header");
  if (!options.resign) {
    return {
      ...request,
      stagedBlob: {
        ...staged,
        writeHeader: { ...header, ...overrides },
      },
    };
  }
  const { signature: _signature, ...unsigned } = header;
  const resigned = await signWriteHeader(
    { ...unsigned, ...overrides },
    owner.signing.signingPrivateKey,
  );
  return {
    ...request,
    stagedBlob: { ...staged, writeHeader: { ...resigned } },
  };
}

export async function createStagedBindWithSync(
  fixture: DocumentVersionFixture,
  options: { readonly slotId?: string } = {},
) {
  const blobId = crypto.randomUUID();
  const { request } = await buildBind({
    blobId,
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
    ...(options.slotId === undefined ? {} : { slotId: options.slotId }),
    stagedBlob: await stageBlob(fixture.owner, blobId),
  });
  const sync = await createFirstUpdateSyncRequest(fixture);
  return {
    blobId,
    request: { ...request, documentSync: sync.request },
    sync,
    updateId: sync.id,
  };
}

export async function loadDocumentBindingsAndUpdates(documentId: string) {
  const [bindings, updates] = await Promise.all([
    db
      .select({ blobId: attachmentBindings.blobId })
      .from(attachmentBindings)
      .where(eq(attachmentBindings.documentId, documentId)),
    db
      .select({ id: documentUpdates.id })
      .from(documentUpdates)
      .where(eq(documentUpdates.documentId, documentId)),
  ]);
  return {
    bindingBlobIds: bindings.map((row) => row.blobId),
    updateIds: updates.map((row) => row.id),
  };
}

export async function uploadRawMemoryStagePart(input: {
  readonly bytes: Uint8Array;
  readonly partNumber: number;
  readonly stage: {
    readonly organizationId: string;
    readonly stageId: string;
    readonly uploadId: string;
  };
}): Promise<void> {
  const store = blobAttachmentTestRuntime.blobObjectStore;
  if (!isSignedMemoryStore(store)) {
    throw new Error("Expected signed memory blob store with test uploadPart");
  }
  await store.uploadPart({
    body: {
      byteLength: input.bytes.byteLength,
      bytes: input.bytes,
      sha256: sha256Hex(input.bytes),
    },
    key: storageKeyForBlobStage(
      input.stage.organizationId,
      input.stage.stageId,
    ),
    partNumber: input.partNumber,
    uploadId: input.stage.uploadId,
  });
}

export async function createDeclaredStageBindScenario(input: {
  readonly uploaded: "envelope" | "nothing" | "tampered";
}) {
  const fixture = await documentWithRoot();
  const blobId = crypto.randomUUID();
  const organizationId = await getDefaultOrganizationId(fixture.owner.userId);
  const { bytes } = await createBlobEnvelopeFixture({
    blobId,
    organizationId,
  });
  const sha256 = sha256Hex(bytes);
  const stage = await initiateMultipartBlobStage(blobAttachmentTestRuntime, {
    byteLength: bytes.byteLength,
    firstParts: firstPartOf(bytes),
    organizationId,
    sha256,
    userId: fixture.owner.userId,
  });
  if (input.uploaded !== "nothing") {
    await uploadRawMemoryStagePart({
      bytes:
        input.uploaded === "envelope" ? bytes : bytes.map((byte) => byte ^ 1),
      partNumber: 1,
      stage,
    });
  }
  const stagedBlob = { sha256, stageId: stage.stageId };
  const { request } = await buildBind({
    blobId,
    document: fixture.document,
    owner: fixture.owner,
    root: fixture.root,
    stagedBlob,
  });
  return {
    ...fixture,
    blobId,
    bytes,
    key: storageKeyForBlobStage(organizationId, stage.stageId),
    request,
    stage,
    stagedBlob,
  };
}

export function loadStoredBlobs(blobId: string) {
  return blobAttachmentTestRuntime.db
    .select()
    .from(blobs)
    .where(eq(blobs.id, blobId));
}

export async function loadStageCompletedAt(stageId: string) {
  const [row] = await blobAttachmentTestRuntime.db
    .select({ completedAt: blobStages.completedAt })
    .from(blobStages)
    .where(eq(blobStages.id, stageId));
  if (!row) {
    throw new Error(`Expected blob stage row ${stageId}`);
  }
  return row.completedAt;
}
