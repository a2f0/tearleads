import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  PrincipalPolicyAuthorization,
  VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  type DocumentCreateRequest,
  type DocumentCreateSeedRequest,
  documentCreateSeedSyncRequest,
} from "@tearleads/validators/request";
import type {
  DocumentCreateResponse,
  DocumentCreateSeedResponse,
} from "@tearleads/validators/response";
import { lockAccessManifestHeadRows } from "../../../access/read/accessManifestStore";
import { storeVerifiedAccessManifestInTransaction } from "../../../access/write/accessManifestStore";
import { storeDocumentContentKeyBundleInTransaction } from "../../../access/write/documentContentKeyStore";
import { recordDocumentManifestObservationInTransaction } from "../../../access/write/documentManifestObservationStore";
import { readCommitCheckpoint } from "../../../documents/commitLsn";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import {
  releasePurgedObjectReservation,
  restorePurgedDocumentPeerOwners,
} from "../../billing/purgedObjectReservations";
import {
  type AppliedContainerRekey,
  applyContainerRekeys,
  assertOrganizationCarriedRekeyCap,
} from "../../containers/mutations";
import type { ContainerWriterProjectionContext } from "../../containers/writerProjection/types";

import {
  loadRequestSignerPublicKey,
  outgoingWriteHeaderSigners,
} from "../../signerPublicKey";
import { markStoredDocumentManifest } from "../markStoredDocumentManifest";
import { lockDocumentLifecycleInTransaction } from "./documentLifecycleLock";
import { DocumentMutationError, toMutationError } from "./errors";
import { uniqueSortedContainerIds } from "./linkSetMutationLocks";
import {
  type CreatedDocumentSeed,
  rememberCreatedDocumentSeed,
} from "./shared/createdDocumentSeed";
import type { LockedContainerHeadRows } from "./shared/currentContainerPaths";
import {
  assertCreateCanAdvanceDocumentHead,
  insertDocumentRow,
  touchContainers,
} from "./shared/documentRows";
import {
  documentMutationAcknowledgement,
  toStoredContentKeyBundleInput,
} from "./shared/records";
import {
  verifyDocumentEvent,
  verifyDocumentManifestFromRequest,
} from "./shared/verification";
import {
  appendDocumentCreateSeed,
  type DocumentCreateSeedResult,
} from "./syncDocument";
import type { CreateDocumentInput } from "./types";

export interface DocumentCreateWorkflowResult {
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  /** Seed update ids this create inserted, for the update broadcast. */
  readonly insertedUpdateIds: readonly string[];
  /** The containers the new document is linked to, for the broadcast. */
  readonly linkedContainerIds: readonly string[];
  readonly response: DocumentCreateResponse;
}

/** A create committed in the caller's transaction, and its link set. */
export interface DocumentCreatedInTransaction {
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly createdDocumentSeed: CreatedDocumentSeed;
  readonly created: DocumentCreateResponse;
  readonly linkedContainerIds: readonly string[];
  readonly lockedContainerHeads: LockedContainerHeadRows;
}

/**
 * Commits a create's seed in its transaction; see `appendDocumentCreateSeed`.
 * The seed carries its update alone; the sync it stands for takes the rest
 * from `create`. The caller has admitted `syncEligibleOrganizationId` with
 * `assertOrganizationCanSync` in this transaction.
 */
export async function commitDocumentCreateSeedInTransaction(input: {
  readonly create: Pick<
    DocumentCreateRequest,
    "contentKeyBundle" | "targetContainerPathRefs"
  >;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly seed: DocumentCreateSeedRequest | undefined;
  readonly createdDocumentSeed?: CreatedDocumentSeed | undefined;
  readonly lockedContainerHeads?: LockedContainerHeadRows | undefined;
  readonly syncEligibleOrganizationId: string;
  readonly userId: string;
}): Promise<DocumentCreateSeedResult | null> {
  if (!input.seed) return null;
  const request = documentCreateSeedSyncRequest(input.create, input.seed);
  return appendDocumentCreateSeed({
    documentId: input.documentId,
    executor: input.executor,
    fingerprint: input.fingerprint,
    request,
    createdDocumentSeed: input.createdDocumentSeed,
    lockedContainerHeads: input.lockedContainerHeads,
    signingPublicKey: await loadRequestSignerPublicKey(input.executor, {
      signers: outgoingWriteHeaderSigners(request.outgoingUpdates),
      error: (message, status) => new DocumentMutationError(message, status),
      userId: input.userId,
    }),
    syncEligibleOrganizationId: input.syncEligibleOrganizationId,
    userId: input.userId,
  });
}

/** Read after commit, as a sync response reports its commit position. */
export async function documentCreateSeedResponse(
  db: ApiDatabase,
  seed: DocumentCreateSeedResult,
): Promise<DocumentCreateSeedResponse> {
  return {
    acceptedOutgoingUpdateIds: [...seed.acceptedOutgoingUpdateIds],
    ...(await readCommitCheckpoint(db)),
  };
}

export async function runCreateDocumentWorkflow(
  db: ApiDatabase,
  input: CreateDocumentInput,
): Promise<DocumentCreateWorkflowResult> {
  try {
    const {
      containerPaths,
      containerRekeys,
      created,
      linkedContainerIds,
      seed,
    } = await db.transaction(async (tx) => {
      const {
        containerPaths,
        containerRekeys,
        created,
        linkedContainerIds,
        organizationId,
        lockedContainerHeads,
        createdDocumentSeed,
      } = await createDocumentInTransaction({
        executor: tx,
        fingerprint: input.fingerprint,
        request: input.request,
        userId: input.userId,
      });
      // Public boundary: registration bootstraps its documents via
      // createDocumentWithExecutor directly, so gate only here.
      await assertOrganizationCanSync(tx, organizationId, input.userId);
      const seed = await commitDocumentCreateSeedInTransaction({
        documentId: created.id,
        executor: tx,
        fingerprint: input.fingerprint,
        create: input.request,
        seed: input.request.initialSync,
        createdDocumentSeed,
        lockedContainerHeads,
        syncEligibleOrganizationId: organizationId,
        userId: input.userId,
      });
      // Touch the linked containers just before commit; a seed that inserted
      // its update already touched them, last.
      if ((seed?.insertedUpdateIds.length ?? 0) === 0) {
        await touchContainers(tx, linkedContainerIds);
      }
      return {
        containerPaths,
        containerRekeys,
        created,
        linkedContainerIds,
        seed,
      };
    });
    if (!seed) {
      return {
        containerPaths,
        containerRekeys,
        insertedUpdateIds: [],
        linkedContainerIds,
        response: created,
      };
    }
    return {
      containerPaths,
      containerRekeys,
      insertedUpdateIds: seed.insertedUpdateIds,
      linkedContainerIds,
      response: {
        ...created,
        initialSync: await documentCreateSeedResponse(db, seed),
      },
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}

async function lockCreateContainerPath(
  executor: DatabaseTransaction,
  request: DocumentCreateRequest,
) {
  // Freeze the authorizing path through commit. Deletion takes the same
  // container heads exclusively before checking emptiness and deleting rows.
  const rows = await lockAccessManifestHeadRows(
    "container",
    uniqueSortedContainerIds([
      ...(request.targetContainerPathRefs ?? []).map((ref) => ref.containerId),
      ...(request.authorizingContainerPathRefs ?? []).flatMap((path) =>
        path.map((ref) => ref.containerId),
      ),
    ]),
    executor,
    "share",
  );
  return new Map(rows.map((head) => [head.objectId, head]));
}

interface CreateDocumentWithExecutorInput {
  /** "seed" requires a successful initial update before this transaction commits. */
  readonly containerTouch?: "create" | "seed";
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly request: DocumentCreateRequest;
  readonly userId: string;
  /** Container context already verified under this transaction's locks. */
  readonly verifiedContainerContext?:
    | ContainerWriterProjectionContext
    | undefined;
  /** Principal policies already verified under this transaction's locks. */
  readonly verifiedPrincipalPolicies?:
    | readonly PrincipalPolicyAuthorization[]
    | undefined;
}

export async function createDocumentWithExecutor(
  input: CreateDocumentWithExecutorInput,
): Promise<DocumentCreatedInTransaction> {
  const {
    containerPaths,
    containerRekeys,
    created,
    linkedContainerIds,
    lockedContainerHeads,
    createdDocumentSeed,
  } = await createDocumentInTransaction(input);
  if (input.containerTouch !== "seed") {
    await touchContainers(input.executor, linkedContainerIds);
  }
  return {
    containerPaths,
    containerRekeys,
    created,
    linkedContainerIds,
    lockedContainerHeads,
    createdDocumentSeed,
  };
}

/**
 * Starts the id's history once no head, purge, or other user's reservation
 * refuses it. When an organization purge reserved the id for this creator, the
 * insert consumes that reservation; the new head guards the id from then on.
 */
async function insertCreatedDocumentRow(
  input: CreateDocumentWithExecutorInput,
  manifest: VerifiedDocumentLinkSetManifest,
) {
  const { reservedForCreator } = await assertCreateCanAdvanceDocumentHead(
    input.executor,
    manifest.state.documentId,
    manifest.state.linkedContainerIds,
    input.userId,
  );
  const document = await insertDocumentRow({
    createdByFingerprint: input.fingerprint,
    executor: input.executor,
    manifest,
  });
  let hasRestoredPeerOwners = false;
  if (reservedForCreator) {
    hasRestoredPeerOwners = await restorePurgedDocumentPeerOwners(
      input.executor,
      {
        documentId: manifest.state.documentId,
        recoveryOwnerUserId: input.userId,
      },
    );
    await releasePurgedObjectReservation(input.executor, {
      objectId: manifest.state.documentId,
      objectKind: "document",
      userId: input.userId,
    });
  }
  return { document, hasRestoredPeerOwners };
}

async function persistCreatedDocumentArtifacts(
  input: CreateDocumentWithExecutorInput,
  manifest: VerifiedDocumentLinkSetManifest,
) {
  const { document, hasRestoredPeerOwners } = await insertCreatedDocumentRow(
    input,
    manifest,
  );
  await storeVerifiedAccessManifestInTransaction(
    { verifiedManifest: manifest },
    input.executor,
  );
  // Epoch-1 document creates currently admit one linked container; keep the
  // structural carry-node guard here so multi-link creates can never bypass it.
  if (manifest.state.linkedContainerIds.length >= 2) {
    await assertOrganizationCarriedRekeyCap(
      input.executor,
      manifest.state.organizationId,
    );
  }
  await markStoredDocumentManifest(input.executor, manifest.manifestHash);
  await recordDocumentManifestObservationInTransaction(input.executor, {
    documentId: manifest.state.documentId,
    manifestHash: manifest.manifestHash,
    userId: input.userId,
  });
  const contentKeyBundle = await storeDocumentContentKeyBundleInTransaction(
    {
      ...toStoredContentKeyBundleInput(
        manifest.state.documentId,
        input.request.contentKeyBundle,
      ),
      // `insertCreatedDocumentRow` inserted this document's row above, and
      // the manifest store kept the head and links it wrote for it.
      carried: { kind: "identifierInserted" },
    },
    input.executor,
  );
  return { contentKeyBundle, document, hasRestoredPeerOwners };
}

// The content-key bundle store resolves the document's current KEK targets
// in this transaction; nothing after it changes heads, links, or epochs, so
// its organization is the one a fresh resolution would return. The caller
// touches the linked containers, as late as it can.
async function createDocumentInTransaction(
  input: CreateDocumentWithExecutorInput,
): Promise<{
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly created: DocumentCreateResponse;
  readonly linkedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly lockedContainerHeads: LockedContainerHeadRows;
  readonly createdDocumentSeed: CreatedDocumentSeed;
}> {
  try {
    const event = await verifyDocumentEvent({
      body: input.request.body,
      event: input.request.event,
      expectedEventType: "document.link",
      executor: input.executor,
      fingerprint: input.fingerprint,
      userId: input.userId,
    });
    // Optional rekeys are key maintenance, not document authorization. Apply
    // them before path/target validation so this write may reference the new
    // container head that it just committed in the same transaction.
    const containerRekeys = await applyContainerRekeys({
      executor: input.executor,
      fingerprint: input.fingerprint,
      requests: input.request.containerRekeys,
      userId: input.userId,
    });
    const lockedContainerHeads = await lockCreateContainerPath(
      input.executor,
      input.request,
    );
    const hasRekeys = (input.request.containerRekeys?.length ?? 0) > 0;
    const {
      context: verifiedContainerContext,
      manifest,
      principalPolicies,
    } = await verifyDocumentManifestFromRequest({
      context: hasRekeys ? undefined : input.verifiedContainerContext,
      event,
      executor: input.executor,
      lockedContainerHeads,
      request: input.request,
      verifiedPrincipalPolicies: hasRekeys
        ? undefined
        : input.verifiedPrincipalPolicies,
    });

    if (
      manifest.state.epoch !== 1 ||
      manifest.state.previousManifestHash !== null
    ) {
      throw new DocumentMutationError(
        "Document create requires an initial link-set manifest",
        400,
      );
    }

    // This lock remains addressable after purge deletes the document and head.
    // Take it before both terminal-state checks so create cannot observe a
    // half-completed purge and then resurrect its retained initial manifest.
    await lockDocumentLifecycleInTransaction(
      input.executor,
      manifest.state.documentId,
    );

    const { contentKeyBundle, document, hasRestoredPeerOwners } =
      await persistCreatedDocumentArtifacts(input, manifest);

    return {
      containerPaths: contentKeyBundle.currentTargets.containerPaths,
      containerRekeys,
      created: {
        id: document.id,
        createdAt: document.createdAt.toISOString(),
        ...(await documentMutationAcknowledgement(manifest, contentKeyBundle)),
      },
      linkedContainerIds: manifest.state.linkedContainerIds,
      organizationId: contentKeyBundle.currentTargets.organizationId,
      lockedContainerHeads,
      createdDocumentSeed: rememberCreatedDocumentSeed(
        input.executor,
        manifest,
        contentKeyBundle,
        hasRestoredPeerOwners,
        { context: verifiedContainerContext, principalPolicies },
      ),
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}
