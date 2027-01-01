import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { blobAuditObjects, blobs } from "@tearleads/api-shared/schema";
import type {
  PrincipalPolicyAuthorization,
  VerifiedContainerAccessManifest,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
  BlobContentKeyTargetEnvelopeRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import { BLOB_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { isUuidV4String } from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import { getBlobContentWriteHeader } from "../../../access/read/blobContentKeyStore";
import {
  BlobKekTargetError,
  resolveCurrentBlobKekTargets,
} from "../../../access/read/blobKekTargets";
import { listCurrentContainerKekTargetClosureIdsMapped } from "../../../access/read/containerKekTargets";
import { uniqueSortedStrings } from "../../../utils/array";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import {
  type AppliedContainerRekey,
  applyContainerRekeys,
} from "../../containers/mutations";
import {
  assertCurrentContainerPathRefGroups,
  loadCurrentDocumentManifest,
} from "../../documents/mutations";
import { loadPrincipalPoliciesForContainerPaths } from "../../principals/reads/principalPolicyProjection";
import {
  loadRequestSignerPublicKey,
  type RequestSigner,
} from "../../signerPublicKey";
import { lockAttachmentAuthorizationHeadsForShare } from "./authorizationLocks";
import { readBlobEvent } from "./records";
import { BlobMutationError } from "./types";

export interface AttachmentAuthorizationProof {
  readonly authorizingContainerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
  readonly documentManifest: VerifiedDocumentLinkSetManifest;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
}

function staleAccessStateError(message: string): BlobMutationError {
  return new BlobMutationError(
    message,
    409,
    BLOB_MUTATION_ERROR_CODES.attachmentAccessStateStale,
  );
}

async function verifyAttachmentAuthorizationProof(input: {
  readonly bodyDocumentId: string;
  readonly bodyDocumentManifestHash: string;
  readonly executor: DatabaseTransaction;
  readonly request: BlobAttachmentBindRequest | BlobAttachmentDetachRequest;
}): Promise<AttachmentAuthorizationProof> {
  const [documentManifest, authorizingContainerPaths] = await Promise.all([
    loadCurrentDocumentManifest(input.bodyDocumentId, input.executor),
    assertCurrentContainerPathRefGroups(
      input.executor,
      input.request.authorizingContainerPathRefs,
      "authorizingContainerPathRefs",
    ),
  ]);

  if (!authorizingContainerPaths || authorizingContainerPaths.length === 0) {
    throw new BlobMutationError(
      "Attachment authorization paths are required",
      400,
    );
  }

  if (input.bodyDocumentManifestHash !== documentManifest.manifestHash) {
    throw staleAccessStateError("Document manifest changed concurrently");
  }

  const expected = uniqueSortedStrings([
    documentManifest.manifestHash,
    ...authorizingContainerPaths.flatMap((path) =>
      path.map((manifest) => manifest.manifestHash),
    ),
  ]);
  const actual = [
    ...readBlobEvent(input.request.event, "Blob event")
      .dependencyManifestHashes,
  ].sort();
  if (
    expected.length !== actual.length ||
    expected.some((hash, index) => hash !== actual[index])
  ) {
    throw new BlobMutationError(
      "Attachment event dependencies do not match supplied paths",
      409,
    );
  }

  const principalPolicies = await loadPrincipalPoliciesForContainerPaths(
    input.executor,
    authorizingContainerPaths,
  );

  return {
    authorizingContainerPaths,
    documentManifest,
    principalPolicies,
  };
}

/**
 * Resolves the one key that signed the attachment request, proves the
 * document authority it cites, and refuses an organization that cannot sync.
 * The queries share one transaction connection, so they run sequentially.
 */
export async function verifyAttachmentAuthorization(
  executor: DatabaseTransaction,
  input: {
    readonly claims: {
      readonly documentId: string;
      readonly documentManifestHash: string;
    };
    readonly request: BlobAttachmentBindRequest | BlobAttachmentDetachRequest;
    readonly signers: readonly RequestSigner[];
    readonly userId: string;
  },
): Promise<{
  readonly proof: AttachmentAuthorizationProof;
  readonly signingPublicKey: Uint8Array;
}> {
  const signingPublicKey = await loadRequestSignerPublicKey(executor, {
    signers: input.signers,
    userId: input.userId,
    error: (message, status) => new BlobMutationError(message, status),
  });
  const proof = await verifyAttachmentAuthorizationProof({
    bodyDocumentId: input.claims.documentId,
    bodyDocumentManifestHash: input.claims.documentManifestHash,
    executor,
    request: input.request,
  });
  await assertOrganizationCanSync(
    executor,
    proof.documentManifest.state.organizationId,
    input.userId,
  );
  return { proof, signingPublicKey };
}

// UUID-validated (as the sync itself does) before reaching the uuid-typed
// lock query, where a malformed id would surface as a 500 instead of a 400.
function documentSyncAuthorizingContainerIds(
  documentSync: DocumentSyncRequest | undefined,
): string[] {
  const containerIds = (
    documentSync?.authorizingContainerPathRefs ?? []
  ).flatMap((path) => path.map((ref) => ref.containerId));
  if (containerIds.some((containerId) => !isUuidV4String(containerId))) {
    throw new BlobMutationError("Document container id is invalid", 400);
  }
  return containerIds;
}

export function createAttachmentAuthorizationLockPlan(input: {
  readonly authorizingContainerIds: readonly string[];
  readonly containerKekTargetClosureIds: readonly string[];
  readonly existingBlobTargets: readonly {
    readonly containerId: string;
    readonly documentId: string;
  }[];
  readonly documentId: string;
  readonly linkedContainerIds: readonly string[];
}): { readonly containerIds: string[]; readonly documentIds: string[] } {
  return {
    containerIds: uniqueSortedStrings([
      ...input.authorizingContainerIds,
      ...input.containerKekTargetClosureIds,
      ...input.linkedContainerIds,
      ...input.existingBlobTargets.map((target) => target.containerId),
    ]),
    documentIds: uniqueSortedStrings([
      input.documentId,
      ...input.existingBlobTargets.map((target) => target.documentId),
    ]),
  };
}

function assertContainerKekTargetClosureUnchanged(
  expectedIds: readonly string[],
  actualIds: readonly string[],
): void {
  if (
    expectedIds.length !== actualIds.length ||
    expectedIds.some((containerId, index) => containerId !== actualIds[index])
  ) {
    throw staleAccessStateError("Blob content-key target heads are stale");
  }
}

async function resolveExistingBlobTargetsForLock(input: {
  readonly blobId: string;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly organizationId: string;
}) {
  try {
    await assertStoredBlobOrganizationMatches({
      blobId: input.blobId,
      executor: input.executor,
      expectedOrganizationId: input.organizationId,
    });
  } catch (error) {
    if (error instanceof BlobMutationError && error.status === 404) {
      return { concealed: true, targets: [] } as const;
    }
    throw error;
  }
  try {
    // Allow historical parent edges when discovering unrelated sibling
    // bindings for the lock plan, while scoping diagnostics to the mutated
    // document so sibling integrity errors cannot leak inaccessible container
    // UUIDs; the bind's own target scope enforces fresh parent edges under
    // lock in validateCurrentTargetsForBundle.
    const currentTargets = await resolveCurrentBlobKekTargets(
      input.blobId,
      input.executor,
      true,
      undefined,
      { strictDocumentId: input.documentId },
    );
    assertBlobTargetOrganizationMatches({
      actualOrganizationId: currentTargets.organizationId,
      expectedOrganizationId: input.organizationId,
    });
    return { concealed: false, targets: currentTargets.targets } as const;
  } catch (error) {
    if (error instanceof BlobKekTargetError && error.status === 404) {
      return { concealed: false, targets: [] } as const;
    }
    throw error;
  }
}

export async function assertStoredBlobOrganizationMatches(input: {
  readonly blobId: string;
  readonly executor: DatabaseTransaction;
  readonly expectedOrganizationId: string;
}): Promise<void> {
  const storedHeader = await getBlobContentWriteHeader(
    input.blobId,
    input.executor,
  );
  if (!storedHeader) {
    const [existingBlob] = await input.executor
      .select({ id: blobs.id })
      .from(blobs)
      .where(eq(blobs.id, input.blobId))
      .limit(1);
    if (existingBlob) {
      // Existing ciphertext without a verified organization claim is invalid
      // under the clean-break contract. Hide it like every foreign blob id.
      throw new BlobMutationError("Blob not found", 404);
    }

    const [auditedBlob] = await input.executor
      .select({ organizationId: blobAuditObjects.organizationId })
      .from(blobAuditObjects)
      .where(eq(blobAuditObjects.blobId, input.blobId))
      .limit(1);
    if (auditedBlob) {
      assertBlobTargetOrganizationMatches({
        actualOrganizationId: auditedBlob.organizationId,
        expectedOrganizationId: input.expectedOrganizationId,
      });
    }
    return;
  }
  assertBlobTargetOrganizationMatches({
    actualOrganizationId: storedHeader.header.organizationId,
    expectedOrganizationId: input.expectedOrganizationId,
  });
}

export function assertBlobTargetOrganizationMatches(input: {
  readonly actualOrganizationId: string;
  readonly expectedOrganizationId: string;
}): void {
  if (input.actualOrganizationId !== input.expectedOrganizationId) {
    // Match an unknown blob so callers cannot probe cross-organization ids.
    throw new BlobMutationError("Blob not found", 404);
  }
}

export function assertRequestedBlobTargetHeadsAreKnown(input: {
  readonly documentId: string;
  readonly linkedContainerIds: readonly string[];
  readonly requestedTargets: readonly {
    readonly containerId: string;
    readonly documentId: string;
  }[];
}): void {
  const linked = new Set(input.linkedContainerIds);
  if (
    input.requestedTargets.some(
      (target) => target.documentId !== input.documentId,
    )
  ) {
    throw new BlobMutationError("Blob content-key target heads are stale", 409);
  }
  if (
    input.requestedTargets.some((target) => !linked.has(target.containerId))
  ) {
    throw staleAccessStateError("Blob content-key target heads are stale");
  }
  if (input.requestedTargets.length > linked.size) {
    throw new BlobMutationError("Blob content-key target heads are stale", 409);
  }
}

async function lockValidatedAttachmentClosureHeads(input: {
  readonly authorizingContainerIds: readonly string[];
  readonly documentId: string;
  readonly documentSync?: DocumentSyncRequest | undefined;
  readonly existingBlobTargets: readonly {
    readonly containerId: string;
    readonly documentId: string;
  }[];
  readonly executor: DatabaseTransaction;
  readonly linkedContainerIds: readonly string[];
}) {
  const strictClosureSeedIds = new Set([
    ...input.authorizingContainerIds,
    ...input.linkedContainerIds,
  ]);
  const containerKekTargetSeedIds = uniqueSortedStrings([
    ...input.authorizingContainerIds,
    ...input.linkedContainerIds,
    ...input.existingBlobTargets.map((target) => target.containerId),
  ]);
  const mapError = (message: string, status: 404 | 409) =>
    new BlobMutationError(message, status);
  const closureIds = await listCurrentContainerKekTargetClosureIdsMapped(
    containerKekTargetSeedIds,
    input.executor,
    mapError,
    strictClosureSeedIds,
  );
  // A carried document sync locks the document's linked heads (already in
  // the plan) and its own authorizing paths, which may name other ancestors.
  // Take them here, ahead of the blob rows, with the document head FOR UPDATE:
  // the sync then locks nothing new after the bind's blob-row locks.
  const lockPlan = createAttachmentAuthorizationLockPlan({
    authorizingContainerIds: [
      ...input.authorizingContainerIds,
      ...documentSyncAuthorizingContainerIds(input.documentSync),
    ],
    containerKekTargetClosureIds: closureIds,
    documentId: input.documentId,
    existingBlobTargets: input.existingBlobTargets,
    linkedContainerIds: input.linkedContainerIds,
  });
  const lockedHeads = await lockAttachmentAuthorizationHeadsForShare({
    ...lockPlan,
    exclusiveDocumentId: input.documentSync ? input.documentId : undefined,
    executor: input.executor,
  });
  const lockedClosureIds = await listCurrentContainerKekTargetClosureIdsMapped(
    containerKekTargetSeedIds,
    input.executor,
    mapError,
    strictClosureSeedIds,
  );
  assertContainerKekTargetClosureUnchanged(closureIds, lockedClosureIds);
  return lockedHeads;
}

/**
 * Pin the complete authorization and key-target frontiers before an attachment
 * write. The container-then-document order matches document mutations, while
 * holding every target head prevents a concurrent relink or rekey from making
 * a bind's wrappers stale before commit.
 */
export async function lockAttachmentAuthorizationForShare(input: {
  readonly blobId?: string;
  readonly contentKeyTargets?: readonly BlobContentKeyTargetEnvelopeRequest[];
  readonly documentId: string;
  /** The bind's validated carried sync; detach never passes one. */
  readonly documentSync?: DocumentSyncRequest | undefined;
  readonly executor: DatabaseTransaction;
  readonly proof: AttachmentAuthorizationProof;
  readonly request: BlobAttachmentBindRequest | BlobAttachmentDetachRequest;
}) {
  const existingBlobResolution =
    input.blobId === undefined || input.contentKeyTargets === undefined
      ? { concealed: false, targets: [] }
      : await resolveExistingBlobTargetsForLock({
          blobId: input.blobId,
          documentId: input.documentId,
          executor: input.executor,
          organizationId: input.proof.documentManifest.state.organizationId,
        });
  const existingBlobTargets = existingBlobResolution.targets;
  const linkedContainerIds =
    input.proof.documentManifest.state.linkedContainerIds;
  const authorizingContainerIds = input.proof.authorizingContainerPaths.flatMap(
    (path) => path.map((manifest) => manifest.state.containerId),
  );
  if (input.contentKeyTargets !== undefined) {
    assertRequestedBlobTargetHeadsAreKnown({
      documentId: input.documentId,
      linkedContainerIds,
      requestedTargets: input.contentKeyTargets,
    });
  }
  if (existingBlobResolution.concealed) {
    throw new BlobMutationError("Blob not found", 404);
  }
  const lockedHeads = await lockValidatedAttachmentClosureHeads({
    authorizingContainerIds,
    documentId: input.documentId,
    documentSync: input.documentSync,
    existingBlobTargets,
    executor: input.executor,
    linkedContainerIds,
  });

  const lockedManifest = await loadCurrentDocumentManifest(
    input.documentId,
    input.executor,
    lockedHeads.documentHeads.get(input.documentId) ?? null,
  );
  if (
    lockedManifest.manifestHash !== input.proof.documentManifest.manifestHash
  ) {
    throw staleAccessStateError("Document manifest changed concurrently");
  }
  await assertCurrentContainerPathRefGroups(
    input.executor,
    input.request.authorizingContainerPathRefs,
    "authorizingContainerPathRefs",
    lockedHeads.containerHeads,
  );
  return lockedHeads.containerHeads;
}

export function applyAttachmentContainerRekeys(input: {
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly request: BlobAttachmentBindRequest | BlobAttachmentDetachRequest;
  readonly userId: string;
}): Promise<AppliedContainerRekey[]> {
  // Attachment writes accept signed container.rekey payloads before reading
  // current authorization paths or KEK targets, so stale key material can be
  // repaired in the same transaction as the blob write.
  return applyContainerRekeys({
    executor: input.executor,
    fingerprint: input.fingerprint,
    requests: input.request.containerRekeys,
    userId: input.userId,
  });
}
