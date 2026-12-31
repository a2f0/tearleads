import { db } from "@tearleads/api-shared/postgres";
import { attachmentBindings, blobs } from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import { bindBlobAttachment } from "../../../src/services/blobs/blobMutations";
import type { ApiServiceRuntime } from "../../../src/services/runtime";
import { sha256Hex } from "../../../src/utils/sha256";
import { registerServiceUser } from "../auth/registerServiceUser";
import { buildRootContainerRekeyMutation } from "../containers/containerRekey";
import { createCurrentDocumentProjection } from "../currentProtocolProjection";
import { createServiceTestRuntime } from "../serviceRuntime";
import {
  bootstrapRoot,
  buildBindRequest,
  createDocumentFixture,
  runtime as defaultMutationRuntime,
  registerOnly,
  stageEncryptedBlob,
} from "./blobMutationFixtures";
import { uploadBlobObject } from "./blobObjectStore";
import { blobStageStorageKey } from "./maintenanceFixtures";

export async function createMutationOwnerDocumentFixture() {
  const owner = createTestUser();
  await registerOnly(owner);
  const container = await bootstrapRoot(owner);
  const document = await createDocumentFixture({ container, owner });
  return { container, document, owner };
}

export async function createRekeyedBlobBindScenario(
  options: {
    readonly mutateRekey?: (
      rekeyRequest: Awaited<
        ReturnType<typeof buildRootContainerRekeyMutation>
      >["request"],
    ) => void;
  } = {},
): Promise<{
  readonly bind: Awaited<ReturnType<typeof buildBindRequest>>;
  readonly blobId: string;
  readonly container: Awaited<ReturnType<typeof bootstrapRoot>>;
  readonly document: Awaited<ReturnType<typeof createDocumentFixture>>;
  readonly owner: TestUser;
  readonly rekey: Awaited<ReturnType<typeof buildRootContainerRekeyMutation>>;
}> {
  const owner = createTestUser();
  await registerOnly(owner);
  const container = await bootstrapRoot(owner);
  const rekey = await buildRootContainerRekeyMutation({
    previous: container,
    signer: owner,
  });
  options.mutateRekey?.(rekey.request);
  const document = await createDocumentFixture({
    container: rekey.container,
    owner,
  });
  const blobId = crypto.randomUUID();
  const bind = await buildBindRequest({
    blobId,
    container: rekey.container,
    document,
    expectedBindingId: null,
    owner,
    slotId: "preview",
    stagedBlob: await stageEncryptedBlob({ blobId, owner }),
  });
  bind.request.containerRekeys = [rekey.request];
  return { bind, blobId, container, document, owner, rekey };
}

export function bindMutationForTest(input: {
  readonly blobId: string;
  readonly owner: TestUser;
  readonly request: BlobAttachmentBindRequest;
  readonly serviceRuntime?: ApiServiceRuntime;
}) {
  return bindBlobAttachment(input.serviceRuntime ?? defaultMutationRuntime, {
    blobId: input.blobId,
    fingerprint: input.owner.fingerprint,
    request: input.request,
    sessionId: "test-session",
    userId: input.owner.userId,
  });
}

export async function createReadableCommittedBlobFixture(input: {
  readonly encryptedBytes: string;
  readonly slotId: string;
  readonly uploadToStore?: boolean;
}) {
  const { registration, user } = await registerServiceUser();
  const document = await createCurrentDocumentProjection({
    containerIds: [registration.rootContainerId],
    createdByFingerprint: await toFingerprint(user.signing.signingPublicKey),
    organizationId: registration.organizationId,
    signerPrivateKey: user.signing.signingPrivateKey,
    signerUserId: registration.userId,
  });
  const storageKey = blobStageStorageKey(
    registration.organizationId,
    crypto.randomUUID(),
  );
  const byteLength = new TextEncoder().encode(input.encryptedBytes).byteLength;
  const sha256 = sha256Hex(input.encryptedBytes);
  const objectStore = createServiceTestRuntime().blobObjectStore;
  if (input.uploadToStore) {
    await uploadBlobObject(objectStore, storageKey, input.encryptedBytes);
  }
  const [blob] = await db
    .insert(blobs)
    .values({ byteLength, sha256, storageKey })
    .returning({ id: blobs.id });
  if (!blob) {
    throw new Error("Failed to create service test blob");
  }
  await db.insert(attachmentBindings).values({
    blobId: blob.id,
    documentId: document.id,
    slotId: input.slotId,
  });
  return {
    blob,
    byteLength,
    document,
    objectStore,
    registration,
    sha256,
    storageKey,
    user,
  };
}
