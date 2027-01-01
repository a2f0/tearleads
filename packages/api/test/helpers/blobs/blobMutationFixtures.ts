import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { documents } from "@tearleads/api-shared/schema";
import type {
  VerifiedAttachmentBinding,
  VerifiedBlobKekTargets,
  VerifiedContainerAccessManifest,
  VerifiedContainerKekState,
  VerifiedDocumentLinkSetManifest,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  deriveDocumentLinkSetManifest,
  verifyDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import { storeVerifiedAccessManifest } from "../../../src/access/write/accessManifestStore";
import {
  asVerifiedContainerManifest,
  bootstrapRoot as bootstrapStoredRoot,
  createSignedAccessEvent,
} from "../keyingWriterProjectionKit";
import { registerUser } from "../registerUser";
import { createServiceTestRuntime } from "../serviceRuntime";
import { signBindRequest } from "./attachmentRequests";
import { stageBlobEnvelopeFixture } from "./stagedBlobEnvelope";

export interface StoredContainerFixture {
  readonly bundle: VerifiedContainerAccessManifest;
  readonly kekState: VerifiedContainerKekState;
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
}

export interface StoredDocumentFixture {
  readonly bundle: VerifiedDocumentLinkSetManifest;
}

interface BuiltBindRequest {
  readonly request: BlobAttachmentBindRequest;
  readonly verifiedBinding: VerifiedAttachmentBinding;
  readonly blobKekTargets: VerifiedBlobKekTargets;
}

export const runtime = createServiceTestRuntime();

export async function registerOnly(user: TestUser): Promise<void> {
  await registerUser(user);
}

/**
 * The registered root as this file's verified fixture shape; the shared kit
 * reads it back from the store and verifies its KEK state.
 */
export async function bootstrapRoot(
  owner: TestUser,
): Promise<StoredContainerFixture> {
  const root = await bootstrapStoredRoot(owner);

  return { ...root, bundle: asVerifiedContainerManifest(root.bundle) };
}

export async function createDocumentFixture(input: {
  readonly container: StoredContainerFixture;
  readonly documentId?: string;
  readonly owner: TestUser;
}): Promise<StoredDocumentFixture> {
  const documentId = input.documentId ?? crypto.randomUUID();
  const body = {
    blobRewraps: [],
    eventType: "document.link" as const,
    containerId: input.container.bundle.state.containerId,
    containerManifestHash: input.container.bundle.manifestHash,
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: [input.container.bundle.manifestHash],
    objectId: documentId,
    objectKind: "document",
    organizationId: input.container.bundle.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  const state = {
    version: 1 as const,
    documentId,
    organizationId: input.container.bundle.state.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash: event.eventHash,
    linkedContainerIds: [input.container.bundle.state.containerId],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const verified = await verifyDocumentLinkSetManifest({
    authorizingContainerPaths: [[input.container.bundle]],
    event,
    expectedManifestHash: await computeAccessManifestHash(manifest),
    manifest,
    principalPolicies: input.container.principalPolicies ?? [],
    targetContainerPath: [input.container.bundle],
  });
  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  await db.insert(documents).values({
    id: documentId,
    createdByFingerprint: input.owner.fingerprint,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: verified.value }, db);

  return { bundle: verified.value };
}

export function stageEncryptedBlob(
  input: Parameters<typeof stageBlobEnvelopeFixture>[1],
  serviceRuntime: typeof runtime = runtime,
) {
  return stageBlobEnvelopeFixture(serviceRuntime, input);
}

export async function buildBindRequest(input: {
  readonly activeBindings?: readonly VerifiedAttachmentBinding[];
  readonly blobId: string;
  readonly bindingId?: string;
  readonly container: StoredContainerFixture;
  readonly document: StoredDocumentFixture;
  readonly documents?: readonly StoredDocumentFixture[];
  readonly expectedBindingId: string | null;
  readonly owner: TestUser;
  readonly slotId: string;
  readonly stagedBlob?: Awaited<ReturnType<typeof stageEncryptedBlob>>;
}): Promise<BuiltBindRequest> {
  const { container } = input;
  const { binding, request, targets } = await signBindRequest({
    activeBindings: input.activeBindings,
    bindingId: input.bindingId,
    blobId: input.blobId,
    containerKekStates: [container.kekState],
    documentManifest: input.document.bundle,
    documentManifests: input.documents?.map(({ bundle }) => bundle),
    expectedBindingId: input.expectedBindingId,
    linkedContainerManifests: [container.bundle],
    owner: input.owner,
    paths: [[container.bundle]],
    principalPolicies: container.principalPolicies ?? [],
    slotId: input.slotId,
    stagedBlob: input.stagedBlob,
  });
  return { request, verifiedBinding: binding, blobKekTargets: targets };
}
