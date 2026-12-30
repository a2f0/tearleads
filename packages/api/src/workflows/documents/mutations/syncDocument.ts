import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { DocumentSyncResponse } from "@tearleads/validators/response";
import {
  getDocumentContentKeyBundle,
  type StoredDocumentContentKeyBundle,
} from "../../../access/read/documentContentKeyStore";
import { readCommitCheckpoint } from "../../../documents/commitLsn";
import { readDocumentCommittedVersionVector } from "../../../documents/documentPeerOwners";
import { readProcessedThroughSequence } from "../../../documents/documentProcessedCursor";
import { countDocumentUpdatesThrough } from "../../../documents/documentUpdateCount";
import {
  assertMinLsnSatisfied,
  readDocumentUpdateUpperBound,
  resolveDocumentUpdateCursorBounds,
} from "../../../documents/documentUpdateStore";
import type { AppliedContainerRekey } from "../../containers/mutations";
import {
  assertSignerFingerprintCurrent,
  loadRequestSignerPublicKey,
  outgoingWriteHeaderSigners,
} from "../../signerPublicKey";
import type { appendDocumentUpdates } from "./appendOutgoingUpdates";
import { DocumentMutationError, toMutationError } from "./errors";
import type { CreatedDocumentSeed } from "./shared/createdDocumentSeed";
import { assertProvisionedDocumentInitialUpdate } from "./shared/provisionedInitialUpdate";
import { resolveSyncPullPagePlan } from "./syncPullPagination";
import {
  buildPaginatedSyncPullResponse,
  listMissingSyncUpdatesForResponse,
} from "./syncPullResponse";
import {
  type CreateSeedContext,
  commitSyncDocumentWrites,
  type SyncDocumentWriteInput,
  touchAcceptedSyncTargets,
} from "./syncWriteCommit";
import type { SyncDocumentInput, SyncSigningAuthority } from "./types";

async function syncDocumentTransaction(
  input: SyncDocumentWriteInput & {
    readonly cursorHmacKey: string;
    readonly maxResponseBytes?: number | undefined;
  },
) {
  const committed = await commitSyncDocumentWrites(input);
  const result = await buildSyncDocumentTransactionResult({
    ...committed,
    cursorHmacKey: input.cursorHmacKey,
    documentId: input.documentId,
    executor: input.tx,
    maxResponseBytes: input.maxResponseBytes,
    request: input.request,
  });
  // Touch the linked containers last, so their rows stay locked only from
  // here to commit rather than through the pull page.
  await touchAcceptedSyncTargets({
    currentTargets: committed.currentTargets,
    documentId: input.documentId,
    executor: input.tx,
    insertedUpdateIds: committed.appendResult.insertedUpdateIds,
  });
  return {
    ...result,
    containerPaths: committed.currentTargets.containerPaths,
    containerRekeys: committed.containerRekeys,
    ...(committed.createdContentKeyEpoch === undefined
      ? {}
      : { createdContentKeyEpoch: committed.createdContentKeyEpoch }),
    linkedContainerIds: committed.currentTargets.targets.map(
      (target) => target.containerId,
    ),
  };
}

function assertPaginatedPullSupported(request: DocumentSyncRequest): void {
  if (request.supportsPullPagination !== true) {
    throw new DocumentMutationError(
      "Paginated document pull support is required",
      400,
    );
  }
}

async function buildSyncDocumentTransactionResult(input: {
  readonly appendResult: Awaited<ReturnType<typeof appendDocumentUpdates>>;
  readonly contentKeyBundle: StoredDocumentContentKeyBundle;
  readonly cursorHmacKey: string | null;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly maxResponseBytes?: number | undefined;
  readonly request: DocumentSyncRequest;
}) {
  assertPaginatedPullSupported(input.request);
  // A replica may advance between statements, which is safe only in this
  // order: first prove it reached the requested commit, then freeze a
  // snapshot bound at that point or later.
  await assertMinLsnSatisfied(input.executor, input.request.minLsn);
  const upperBound = await readDocumentUpdateUpperBound(
    input.executor,
    input.documentId,
  );
  const pullIdentity = {
    contentKeyEpoch: input.contentKeyBundle.contentKeyEpoch,
    documentId: input.documentId,
    linkSetManifestHash: input.contentKeyBundle.linkSetManifestHash,
    targetHash: input.contentKeyBundle.targetHash,
  };
  const pullPagePlan = await resolveSyncPullPagePlan({
    countUpdatesThrough: (sequence) =>
      countDocumentUpdatesThrough(input.executor, {
        documentId: input.documentId,
        sequence,
      }),
    cursorHmacKey: input.cursorHmacKey,
    identity: pullIdentity,
    processedThroughSequence: await readProcessedThroughSequence(
      input.executor,
      {
        documentId: input.documentId,
        processedThroughUpdateId: input.request.processedThroughUpdateId,
      },
    ),
    request: input.request,
    resolveCursorBounds: (cursor) =>
      resolveDocumentUpdateCursorBounds(input.executor, {
        ...cursor,
        documentId: input.documentId,
      }),
    upperBound,
  });
  const committedVersionVector =
    input.request.includeCommittedFrontier === true ||
    pullPagePlan.processedCursorMissing === true
      ? await readDocumentCommittedVersionVector(
          input.executor,
          input.documentId,
        )
      : undefined;
  const planWithFrontier =
    committedVersionVector === undefined
      ? pullPagePlan
      : { ...pullPagePlan, committedVersionVector };
  const { entries, page } = await listMissingSyncUpdatesForResponse({
    contentKeyBundle: input.contentKeyBundle,
    documentId: input.documentId,
    executor: input.executor,
    pullPagePlan: planWithFrontier,
    request: input.request,
  });
  // The client planned this sync against the bundle and targets the request's
  // expectations name, and the server refuses any other pair, so the response
  // carries neither back.
  const acceptedCreatedAt = input.appendResult.acceptedOutgoingUpdateCreatedAt;
  const responseBase = {
    ...(Object.keys(acceptedCreatedAt).length > 0
      ? { acceptedOutgoingUpdateCreatedAt: acceptedCreatedAt }
      : {}),
    acceptedOutgoingUpdateIds: input.appendResult.acceptedOutgoingUpdateIds,
    documentId: input.documentId,
  };
  const responseWithoutCommit = await buildPaginatedSyncPullResponse({
    base: responseBase,
    cursorHmacKey: input.cursorHmacKey,
    entries,
    identity: pullIdentity,
    loadContentKeyBundle: (contentKeyEpoch) =>
      getDocumentContentKeyBundle(
        input.documentId,
        contentKeyEpoch,
        input.executor,
      ),
    ...(input.maxResponseBytes === undefined
      ? {}
      : { maxBytes: input.maxResponseBytes }),
    page,
    plan: planWithFrontier,
  });
  return {
    insertedUpdateIds: [...input.appendResult.insertedUpdateIds],
    responseWithoutCommit,
  };
}

export interface DocumentSyncWorkflowResult {
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly createdContentKeyEpoch?: number | undefined;
  /**
   * Update ids newly inserted by this sync, excluding idempotent duplicates the
   * client re-sent on retry. The `document_update_created` broadcast is gated on
   * this being non-empty so a retry that only re-acknowledges already-stored
   * updates does not re-ping peers with a redundant pull. The response's
   * `acceptedOutgoingUpdateIds` still reflects every acknowledged outgoing id
   * for the caller's own pending-queue reconciliation.
   */
  readonly insertedUpdateIds: readonly string[];
  /** The document's current KEK target containers, for the update broadcast. */
  readonly linkedContainerIds: readonly string[];
  readonly response: DocumentSyncResponse;
}

interface DocumentCreateSeedInput {
  readonly createdDocumentSeed?: CreatedDocumentSeed | undefined;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly request: DocumentSyncRequest;
  /** Non-null because create and attachment-bind seeds always append an update. */
  readonly signingPublicKey: Uint8Array;
  readonly lockedContainerHeads?: CreateSeedContext["lockedContainerHeads"];
  readonly userId: string;
}

export interface DocumentCreateSeedResult {
  readonly acceptedOutgoingUpdateIds: readonly string[];
  readonly createdContentKeyEpoch?: number | undefined;
  /** Empty when the seed was already committed (a retried create). */
  readonly insertedUpdateIds: readonly string[];
}

/**
 * The seed's response keeps only its accepted ids, so it skips the pull page
 * and keeps the page's request checks: the minimum commit position, the
 * pagination requirement, and the pull cursor, which never authenticates
 * without a signing key.
 */
async function assertCreateSeedPullRequest(input: {
  readonly contentKeyBundle: StoredDocumentContentKeyBundle;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly request: DocumentSyncRequest;
}): Promise<void> {
  assertPaginatedPullSupported(input.request);
  await assertMinLsnSatisfied(input.executor, input.request.minLsn);
  await resolveSyncPullPagePlan({
    countUpdatesThrough: () =>
      Promise.reject(new Error("A create seed's pull has no upper bound")),
    cursorHmacKey: null,
    identity: {
      contentKeyEpoch: input.contentKeyBundle.contentKeyEpoch,
      documentId: input.documentId,
      linkSetManifestHash: input.contentKeyBundle.linkSetManifestHash,
      targetHash: input.contentKeyBundle.targetHash,
    },
    request: input.request,
    resolveCursorBounds: () =>
      Promise.reject(new Error("A create seed's pull cursor never verifies")),
    upperBound: null,
  });
}

async function commitDocumentCreateSeed(
  input: DocumentCreateSeedInput & {
    readonly enforceSyncEligibility: boolean;
    readonly seed: CreateSeedContext;
  },
): Promise<DocumentCreateSeedResult> {
  assertProvisionedDocumentInitialUpdate(input.request);

  try {
    const committed = await commitSyncDocumentWrites({
      ...input,
      signingAuthority: {
        kind: "write",
        signingPublicKey: input.signingPublicKey,
      },
      tx: input.executor,
    });
    await assertCreateSeedPullRequest({
      contentKeyBundle: committed.contentKeyBundle,
      documentId: input.documentId,
      executor: input.executor,
      request: input.request,
    });
    await touchAcceptedSyncTargets({
      currentTargets: committed.currentTargets,
      documentId: input.documentId,
      executor: input.executor,
      insertedUpdateIds: committed.appendResult.insertedUpdateIds,
    });
    return {
      acceptedOutgoingUpdateIds:
        committed.appendResult.acceptedOutgoingUpdateIds,
      ...(committed.createdContentKeyEpoch === undefined
        ? {}
        : { createdContentKeyEpoch: committed.createdContentKeyEpoch }),
      insertedUpdateIds: [...committed.appendResult.insertedUpdateIds],
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}

/**
 * Commits the one encrypted update born with a provisioned document.
 * This stays out of the document-mutations facade: bypassing billing is valid
 * only for the freshly-created artifact in an organization-provisioning
 * transaction.
 */
export async function appendProvisionedDocumentInitialUpdate(
  input: DocumentCreateSeedInput,
): Promise<void> {
  await commitDocumentCreateSeed({
    ...input,
    enforceSyncEligibility: false,
    seed: {
      documentInsertedInTransaction: true,
      syncEligibleOrganizationId: null,
      createdDocumentSeed: input.createdDocumentSeed,
      lockedContainerHeads: input.lockedContainerHeads,
    },
  });
}

/**
 * Commits an ordinary create's seed in the create transaction. It is held to
 * the same sync eligibility and write checks as the standalone sync it
 * replaces, so a seed the sync would refuse fails the create instead.
 * `syncEligibleOrganizationId` is the organization the create already
 * admitted with `assertOrganizationCanSync` in this transaction.
 */
export function appendDocumentCreateSeed(
  input: DocumentCreateSeedInput & {
    readonly syncEligibleOrganizationId: string;
  },
): Promise<DocumentCreateSeedResult> {
  return commitDocumentCreateSeed({
    ...input,
    enforceSyncEligibility: true,
    seed: {
      documentInsertedInTransaction: true,
      syncEligibleOrganizationId: input.syncEligibleOrganizationId,
      lockedContainerHeads: input.lockedContainerHeads,
      createdDocumentSeed: input.createdDocumentSeed,
    },
  });
}

/**
 * Commits the deferred first update an attachment bind carries, in the bind
 * transaction after its binding row, under the same checks as the standalone
 * sync it replaces. The bind already holds this document's head FOR UPDATE and
 * every container head the write locks (see
 * `lockAttachmentAuthorizationForShare`), so the write takes no head lock
 * after the bind's blob-row locks and the global container -> document ->
 * blob lock order holds.
 */
export function appendAttachmentBindDocumentSync(
  input: DocumentCreateSeedInput & {
    readonly syncEligibleOrganizationId: string;
  },
): Promise<DocumentCreateSeedResult> {
  return commitDocumentCreateSeed({
    ...input,
    enforceSyncEligibility: true,
    seed: {
      documentInsertedInTransaction: false,
      headLocksHeld: true,
      lockedContainerHeads: input.lockedContainerHeads,
      syncEligibleOrganizationId: input.syncEligibleOrganizationId,
    },
  });
}

// Only `outgoingUpdates` verify against `signingPublicKey`; `containerRekeys`
// resolves its own signer key inside `applyContainerRekeys`.
async function loadSyncSigningAuthority(
  tx: DatabaseTransaction,
  input: SyncDocumentInput,
): Promise<SyncSigningAuthority> {
  const signerCheck = {
    ...input,
    error: (message: string, status: 403) =>
      new DocumentMutationError(message, status),
  };
  if (input.request.outgoingUpdates.length > 0) {
    return {
      kind: "write",
      signingPublicKey: await loadRequestSignerPublicKey(tx, {
        error: signerCheck.error,
        signers: outgoingWriteHeaderSigners(input.request.outgoingUpdates),
        userId: input.userId,
      }),
    };
  }
  await assertSignerFingerprintCurrent(tx, signerCheck);
  return { kind: "readOnly" };
}

export async function runDocumentSyncWorkflow(
  db: ApiDatabase,
  input: SyncDocumentInput,
  cursorHmacKey: string,
): Promise<DocumentSyncWorkflowResult> {
  try {
    // Read the signer key inside the transaction (parity with the link-set
    // path) so a concurrent key rotation/revocation cannot be bypassed for
    // the in-flight window.
    const transactionResult = await db.transaction(async (tx) =>
      syncDocumentTransaction({
        cursorHmacKey,
        documentId: input.documentId,
        enforceSyncEligibility: true,
        fingerprint: input.fingerprint,
        maxResponseBytes: input.maxResponseBytes,
        request: input.request,
        signingAuthority: await loadSyncSigningAuthority(tx, input),
        tx,
        userId: input.userId,
      }),
    );
    const response: DocumentSyncResponse = {
      ...transactionResult.responseWithoutCommit,
      ...(await readCommitCheckpoint(db)),
    };
    return {
      containerPaths: transactionResult.containerPaths,
      containerRekeys: transactionResult.containerRekeys,
      ...(transactionResult.createdContentKeyEpoch === undefined
        ? {}
        : { createdContentKeyEpoch: transactionResult.createdContentKeyEpoch }),
      insertedUpdateIds: transactionResult.insertedUpdateIds,
      linkedContainerIds: transactionResult.linkedContainerIds,
      response,
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}
