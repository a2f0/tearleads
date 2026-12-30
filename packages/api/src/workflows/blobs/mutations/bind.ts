import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  readKeyingCanonicalJson,
  verifyAttachmentBindingEvent,
} from "@tearleads/crypto";
import { storeVerifiedAttachmentBindingInTransaction } from "../../../access/write/attachmentBindingStore";
import { storeBlobContentKeyBundleInTransaction } from "../../../access/write/blobContentKeyStore";
import { readCommitCheckpoint } from "../../../documents/commitLsn";
import type { ParsedDocumentVersionFrontier } from "../../../documents/documentUpdateStore";
import { appendAttachmentBindDocumentSync } from "../../documents/mutations";
import { loadRequestSignerPublicKey } from "../../signerPublicKey";
import { enqueueAttachmentBindTransparencyLeaf } from "../../transparency/activeLog";
import {
  type AttachmentAuthorizationProof,
  applyAttachmentContainerRekeys,
  assertAttachmentOrganizationCanSync,
  assertStoredBlobOrganizationMatches,
  lockAttachmentAuthorizationForShare,
  readBindRequestSession,
  verifyAttachmentAuthorizationProof,
} from "./authorization";
import { bindRequestSigners } from "./bindRequestSigners";
import {
  requireBlobWriteHeader,
  verifyAndStoreStagedBlobWriteHeader,
} from "./bindWriteHeader";
import { registerAttachmentBlobs } from "./blobAuditRegistry";
import { lockBlobMutationRows } from "./blobMutationLocks";
import {
  assertAttachmentDocumentVersionCurrent,
  parseAttachmentDocumentVersion,
} from "./documentVersionPrecondition";
import { toMutationError } from "./errors";
import { assertExistingBlobSourceAuthority } from "./existingBlobAuthority";
import { finalizeAttachmentMutation } from "./finalizeAttachmentMutation";
import {
  detachActiveSlotBinding,
  promoteStagedBlobIfPresent,
  requireSingleActiveAttachmentBindingForSlot,
  reviveBlobIfDereferenced,
} from "./persistence";
import { toBindResponse, toStoredContentKeyBundleInput } from "./records";
import {
  type BindBlobAttachmentInput,
  type BindBlobAttachmentWorkflowResult,
  type BindTransactionResult,
  BlobMutationError,
  type PrevalidatedMultipartBlobStage,
} from "./types";

async function verifyBindEvent(input: {
  readonly activeBinding: Awaited<
    ReturnType<typeof requireSingleActiveAttachmentBindingForSlot>
  >;
  readonly bindBody: ReturnType<typeof readBindRequestSession>["bindBody"];
  readonly blobId: string;
  readonly event: ReturnType<typeof readBindRequestSession>["event"];
  readonly proof: AttachmentAuthorizationProof;
  readonly request: BindBlobAttachmentInput["request"];
  readonly signingPublicKey: Uint8Array;
}) {
  const verified = await verifyAttachmentBindingEvent({
    authorizingContainerPaths: input.proof.authorizingContainerPaths,
    body: readKeyingCanonicalJson(
      input.request.body,
      "Blob attachment bind body",
    ),
    documentManifest: input.proof.documentManifest,
    event: input.event,
    expectedBindingId: input.bindBody.bindingId,
    expectedBlobId: input.blobId,
    expectedDocumentId: input.bindBody.documentId,
    expectedDocumentManifestHash: input.proof.documentManifest.manifestHash,
    expectedPreviousBindingId: input.activeBinding?.id ?? null,
    principalPolicies: input.proof.principalPolicies,
    signerPublicKey: input.signingPublicKey,
  });
  if (!verified.ok) {
    throw verified.error;
  }
  return verified.value;
}

async function verifyAndLockBindSlot(input: {
  readonly bindBody: ReturnType<typeof readBindRequestSession>["bindBody"];
  readonly event: ReturnType<typeof readBindRequestSession>["event"];
  readonly proof: AttachmentAuthorizationProof;
  readonly request: BindBlobAttachmentInput["request"];
  readonly signingPublicKey: Uint8Array;
  readonly blobId: string;
  readonly tx: DatabaseTransaction;
}) {
  const observedActiveBinding =
    await requireSingleActiveAttachmentBindingForSlot({
      documentId: input.bindBody.documentId,
      executor: input.tx,
      slotId: input.bindBody.slotId,
    });
  const verifiedBinding = await verifyBindEvent({
    activeBinding: observedActiveBinding,
    bindBody: input.bindBody,
    blobId: input.blobId,
    event: input.event,
    proof: input.proof,
    request: input.request,
    signingPublicKey: input.signingPublicKey,
  });
  await lockBlobMutationRows({
    blobIds: [
      input.blobId,
      ...(observedActiveBinding ? [observedActiveBinding.blobId] : []),
    ],
    executor: input.tx,
  });
  await assertStoredBlobOrganizationMatches({
    blobId: input.blobId,
    executor: input.tx,
    expectedOrganizationId: input.proof.documentManifest.state.organizationId,
  });
  const activeBinding = await requireSingleActiveAttachmentBindingForSlot({
    documentId: input.bindBody.documentId,
    executor: input.tx,
    slotId: input.bindBody.slotId,
  });
  if (activeBinding?.id !== observedActiveBinding?.id) {
    throw new BlobMutationError("Attachment slot changed concurrently", 409);
  }
  if (!input.request.stagedBlob) {
    await assertExistingBlobSourceAuthority({
      blobId: input.blobId,
      executor: input.tx,
      userId: input.event.signerUserId,
    });
  }
  return { activeBinding, verifiedBinding };
}

async function verifyAndLockBindAuthorization(
  input: BindBlobAttachmentInput,
  bindBody: Pick<
    ReturnType<typeof readBindRequestSession>["bindBody"],
    "documentId" | "documentManifestHash"
  >,
  tx: DatabaseTransaction,
) {
  // These queries share one transaction connection, so run sequentially.
  const signingPublicKey = await loadRequestSignerPublicKey(tx, {
    signers: bindRequestSigners(input.request),
    userId: input.userId,
    error: (message, status) => new BlobMutationError(message, status),
  });
  const proof = await verifyAttachmentAuthorizationProof({
    bodyDocumentId: bindBody.documentId,
    bodyDocumentManifestHash: bindBody.documentManifestHash,
    executor: tx,
    request: input.request,
  });
  await assertAttachmentOrganizationCanSync(tx, proof, input.userId);
  const lockedContainerHeads = await lockAttachmentAuthorizationForShare({
    blobId: input.blobId,
    contentKeyTargets: input.request.contentKeyBundle.targets,
    documentId: bindBody.documentId,
    documentSync: input.request.documentSync,
    executor: tx,
    proof,
    request: input.request,
  });
  return { lockedContainerHeads, proof, signingPublicKey };
}

function storeBindingKeys(
  input: BindBlobAttachmentInput,
  binding: Parameters<typeof toStoredContentKeyBundleInput>[0],
  tx: DatabaseTransaction,
) {
  return storeBlobContentKeyBundleInTransaction(
    toStoredContentKeyBundleInput(binding, input.request.contentKeyBundle),
    tx,
  );
}

/**
 * Commits any carried document sync after the binding row (so no reader sees
 * content naming an unbound attachment), then runs `finalizeAttachmentMutation`
 * after all projection locks while skipping duplicate document/container
 * touches when the carried sync inserted updates.
 */
async function appendCarriedSyncAndFinalizeBind(input: {
  readonly activeBinding: Awaited<
    ReturnType<typeof requireSingleActiveAttachmentBindingForSlot>
  >;
  readonly bindInput: BindBlobAttachmentInput;
  readonly documentId: string;
  readonly lockedContainerHeads: Awaited<
    ReturnType<typeof lockAttachmentAuthorizationForShare>
  >;
  readonly proof: AttachmentAuthorizationProof;
  readonly signingPublicKey: Uint8Array;
  readonly tx: DatabaseTransaction;
}): Promise<{
  readonly acceptedOutgoingUpdateIds: readonly string[] | null;
  readonly createdDocumentContentKeyEpoch?: number | undefined;
}> {
  const { documentId, organizationId } = input.proof.documentManifest.state;
  const carriedSync = input.bindInput.request.documentSync
    ? await appendAttachmentBindDocumentSync({
        documentId,
        executor: input.tx,
        fingerprint: input.bindInput.fingerprint,
        lockedContainerHeads: input.lockedContainerHeads,
        request: input.bindInput.request.documentSync,
        signingPublicKey: input.signingPublicKey,
        syncEligibleOrganizationId: organizationId,
        userId: input.bindInput.userId,
      })
    : null;
  await finalizeAttachmentMutation({
    ...(input.activeBinding
      ? { dereferencedBlobId: input.activeBinding.blobId }
      : {}),
    documentId: input.documentId,
    executor: input.tx,
    linkedContainerIds: input.proof.documentManifest.state.linkedContainerIds,
    skipTargetsTouch: (carriedSync?.insertedUpdateIds.length ?? 0) > 0,
  });
  return {
    acceptedOutgoingUpdateIds: carriedSync?.acceptedOutgoingUpdateIds ?? null,
    ...(carriedSync?.createdContentKeyEpoch === undefined
      ? {}
      : { createdDocumentContentKeyEpoch: carriedSync.createdContentKeyEpoch }),
  };
}

async function promoteOrVerifyBindBlob(input: {
  readonly bindInput: BindBlobAttachmentInput & {
    readonly prevalidatedMultipartStage: PrevalidatedMultipartBlobStage | null;
  };
  readonly organizationId: string;
  readonly tx: DatabaseTransaction;
}) {
  const stagedBlob = await promoteStagedBlobIfPresent({
    blobId: input.bindInput.blobId,
    executor: input.tx,
    expectedOrganizationId: input.organizationId,
    prevalidatedMultipartStage: input.bindInput.prevalidatedMultipartStage,
    request: input.bindInput.request,
    userId: input.bindInput.userId,
  });
  if (!input.bindInput.request.stagedBlob) {
    // An absent blob cannot be row-locked during the earlier authorization
    // checks. ensureBlobExists above has now locked the row, so repeat the
    // ownership check in case another organization created it in that window.
    await assertStoredBlobOrganizationMatches({
      blobId: input.bindInput.blobId,
      executor: input.tx,
      expectedOrganizationId: input.organizationId,
    });
  }
  return stagedBlob;
}

type LockedBindAuth = Awaited<
  ReturnType<typeof verifyAndLockBindAuthorization>
>;
type LockedBindSlot = Awaited<ReturnType<typeof verifyAndLockBindSlot>>;

async function persistBindAttachmentAndLog(
  input: {
    readonly activeBinding: LockedBindSlot["activeBinding"];
    readonly bindDocumentVersion: string;
    readonly blobId: string;
    readonly organizationId: string;
    readonly verifiedBinding: LockedBindSlot["verifiedBinding"];
  },
  tx: DatabaseTransaction,
) {
  await detachActiveSlotBinding({
    activeBinding: input.activeBinding,
    executor: tx,
  });
  await storeVerifiedAttachmentBindingInTransaction(input.verifiedBinding, tx, {
    bindDocumentVersion: input.bindDocumentVersion,
  });
  const attachmentTransparencyLeaf =
    await enqueueAttachmentBindTransparencyLeaf(tx, {
      activeBinding: input.activeBinding,
      organizationId: input.organizationId,
      verifiedBinding: input.verifiedBinding,
    });
  // The blob now has an active binding again; clear any prior purge soft-delete
  // so the GC sweep does not reclaim a blob this bind just re-referenced.
  await reviveBlobIfDereferenced({ blobId: input.blobId, executor: tx });
  return attachmentTransparencyLeaf;
}

async function persistBindKeysAndHeaders(
  input: BindBlobAttachmentInput & {
    readonly activeBinding: LockedBindSlot["activeBinding"];
    readonly organizationId: string;
    readonly proof: LockedBindAuth["proof"];
    readonly signingPublicKey: LockedBindAuth["signingPublicKey"];
    readonly stagedBlob: Awaited<ReturnType<typeof promoteOrVerifyBindBlob>>;
    readonly verifiedBinding: LockedBindSlot["verifiedBinding"];
  },
  tx: DatabaseTransaction,
) {
  const contentKeyBundle = await storeBindingKeys(
    input,
    input.verifiedBinding,
    tx,
  );
  const { currentTargets } = contentKeyBundle;
  const writeHeaderHash = await verifyAndStoreStagedBlobWriteHeader({
    blobId: input.blobId,
    blobKekTargets: currentTargets,
    executor: tx,
    proof: input.proof,
    request: input.request,
    signingPublicKey: input.signingPublicKey,
    stagedBlob: input.stagedBlob,
    userId: input.userId,
  });
  // Intentional verification flag day: a legacy blob without a persisted
  // signed write header cannot be re-bound because the receiving client would
  // have no independent proof of who wrote its ciphertext.
  const storedWriteHeader = await requireBlobWriteHeader(input.blobId, tx);
  await registerAttachmentBlobs({
    blobIds: [
      input.verifiedBinding.blobId,
      input.activeBinding?.blobId ?? null,
    ],
    executor: tx,
    organizationId: input.organizationId,
  });
  return {
    contentKeyBundle,
    currentTargets,
    writeHeaderHash: writeHeaderHash ?? storedWriteHeader.headerHash,
  };
}

async function bindBlobAttachmentTransaction(
  input: BindBlobAttachmentInput & {
    readonly documentVersion: ParsedDocumentVersionFrontier;
    readonly prevalidatedMultipartStage: PrevalidatedMultipartBlobStage | null;
  },
  tx: DatabaseTransaction,
): Promise<BindTransactionResult> {
  const { bindBody, event } = readBindRequestSession(input);
  const containerRekeys = await applyAttachmentContainerRekeys({
    executor: tx,
    fingerprint: input.fingerprint,
    request: input.request,
    userId: input.userId,
  });
  const { lockedContainerHeads, proof, signingPublicKey } =
    await verifyAndLockBindAuthorization(input, bindBody, tx);
  const { activeBinding, verifiedBinding } = await verifyAndLockBindSlot({
    bindBody,
    blobId: input.blobId,
    event,
    proof,
    request: input.request,
    signingPublicKey,
    tx,
  });
  // Only once the signed bind is verified, so a caller without write access
  // learns nothing about the document's updates; still under the document
  // head lock taken above, so no update commits after it.
  await assertAttachmentDocumentVersionCurrent({
    documentId: bindBody.documentId,
    executor: tx,
    processedThroughUpdateId: input.request.processedThroughUpdateId,
    rejectForeignUncommittedPeersFor: {
      writerDeviceName: verifiedBinding.event.event.signerDeviceId,
      writerKeyFingerprint: verifiedBinding.event.event.signerKeyFingerprint,
      writerUserId: verifiedBinding.event.event.signerUserId,
    },
    version: input.documentVersion,
  });
  const organizationId = proof.documentManifest.state.organizationId;
  const stagedBlob = await promoteOrVerifyBindBlob({
    bindInput: input,
    organizationId,
    tx,
  });
  const attachmentTransparencyLeaf = await persistBindAttachmentAndLog(
    {
      activeBinding,
      bindDocumentVersion: input.documentVersion.frontierJson,
      blobId: input.blobId,
      organizationId,
      verifiedBinding,
    },
    tx,
  );
  const { contentKeyBundle, currentTargets, writeHeaderHash } =
    await persistBindKeysAndHeaders(
      {
        ...input,
        activeBinding,
        organizationId,
        proof,
        signingPublicKey,
        stagedBlob,
        verifiedBinding,
      },
      tx,
    );
  const { acceptedOutgoingUpdateIds, createdDocumentContentKeyEpoch } =
    await appendCarriedSyncAndFinalizeBind({
      activeBinding,
      bindInput: input,
      documentId: verifiedBinding.documentId,
      lockedContainerHeads,
      proof,
      signingPublicKey,
      tx,
    });
  return {
    acceptedOutgoingUpdateIds,
    attachmentTransparencyLeaf,
    containerPaths: currentTargets.containerPaths,
    containerRekeys,
    ...(createdDocumentContentKeyEpoch === undefined
      ? {}
      : { createdDocumentContentKeyEpoch }),
    linkedContainerIds: currentTargets.targets.map((t) => t.containerId),
    response: toBindResponse({
      binding: verifiedBinding,
      blobId: input.blobId,
      contentKeyBundle,
      currentTargets,
      writeHeaderHash,
    }),
  };
}

export async function runBindBlobAttachmentWorkflow(
  db: ApiDatabase,
  input: BindBlobAttachmentInput & {
    readonly prevalidatedMultipartStage?: PrevalidatedMultipartBlobStage | null;
  },
): Promise<BindBlobAttachmentWorkflowResult> {
  try {
    const documentVersion = parseAttachmentDocumentVersion(
      input.request.documentVersionVector,
    );
    const {
      acceptedOutgoingUpdateIds,
      attachmentTransparencyLeaf,
      containerPaths,
      containerRekeys,
      createdDocumentContentKeyEpoch,
      linkedContainerIds,
      response,
    } = await db.transaction((tx) =>
      bindBlobAttachmentTransaction(
        {
          ...input,
          documentVersion,
          prevalidatedMultipartStage: input.prevalidatedMultipartStage ?? null,
        },
        tx,
      ),
    );
    const base = {
      attachmentTransparencyLeaf,
      containerPaths,
      containerRekeys,
      ...(createdDocumentContentKeyEpoch === undefined
        ? {}
        : { createdDocumentContentKeyEpoch }),
      linkedContainerIds,
    };
    if (acceptedOutgoingUpdateIds === null) {
      return { ...base, response };
    }
    return {
      ...base,
      response: {
        ...response,
        documentSync: {
          acceptedOutgoingUpdateIds: [...acceptedOutgoingUpdateIds],
          ...(await readCommitCheckpoint(db)),
        },
      },
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) throw mutationError;
    throw error;
  }
}
