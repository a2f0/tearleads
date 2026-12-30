import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import { DOCUMENT_SYNC_ERROR_CODES } from "@tearleads/validators/response";
import {
  getDocumentContentKeyBundle,
  getLatestDocumentContentKeyEpoch,
  type StoredDocumentContentKeyBundle,
} from "../../../access/read/documentContentKeyStore";
import {
  DocumentKekTargetError,
  type DocumentKekTargetsRead,
} from "../../../access/read/documentKekTargets";
import {
  DocumentContentKeyBundleError,
  requireAndRefreshCurrentDocumentContentKeyBundle,
  storeDocumentContentKeyBundleInTransaction,
} from "../../../access/write/documentContentKeyStore";
import { enqueueDocumentContentKeyBundleTransparencyLeaf } from "../../transparency/activeLog";
import { toStoredContentKeyBundleInput } from "./shared/records";

interface ResolvedSyncContentKeyBundle {
  readonly contentKeyBundle: StoredDocumentContentKeyBundle;
  readonly createdContentKeyEpoch?: number | undefined;
  /**
   * True when a read-only pull was served against the stored bundle even
   * though it no longer matches the current KEK targets. The response must
   * then describe the bundle's own (stale) targets, not the current ones, so
   * the pair stays self-consistent for the client's plan/response checks.
   */
  readonly servedStaleBundle: boolean;
}

function isStaleSyncStateError(error: unknown): boolean {
  return (
    (error instanceof DocumentContentKeyBundleError ||
      error instanceof DocumentKekTargetError) &&
    error.code === DOCUMENT_SYNC_ERROR_CODES.stateStale
  );
}

async function storeIncomingSyncContentKeyBundle(input: {
  readonly bundle: NonNullable<DocumentSyncRequest["contentKeyBundle"]>;
  readonly createdBundle?: StoredDocumentContentKeyBundle | undefined;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly lockedTargets: DocumentKekTargetsRead;
  readonly request: DocumentSyncRequest;
  readonly userId?: string | undefined;
}): Promise<ResolvedSyncContentKeyBundle> {
  const actorVerification = input.userId
    ? {
        actorUserId: input.userId,
        executor: input.executor,
        ...(input.request.authorizingContainerPathRefs?.length
          ? {
              expectedAuthorizingManifestHashes:
                input.request.authorizingContainerPathRefs.flatMap((path) =>
                  path.map((ref) => ref.manifestHash),
                ),
            }
          : {}),
      }
    : undefined;
  const contentKeyBundle = await storeDocumentContentKeyBundleInTransaction(
    {
      ...toStoredContentKeyBundleInput(
        input.documentId,
        input.bundle,
        actorVerification,
      ),
      resolvedTargets: input.lockedTargets,
      carried: input.createdBundle
        ? { bundle: input.createdBundle, kind: "created" }
        : { kind: "none" },
    },
    input.executor,
  );
  await enqueueDocumentContentKeyBundleTransparencyLeaf(
    input.executor,
    contentKeyBundle,
  );
  return {
    contentKeyBundle,
    ...(contentKeyBundle.epochCreated
      ? { createdContentKeyEpoch: contentKeyBundle.contentKeyEpoch }
      : {}),
    servedStaleBundle: false,
  };
}

/**
 * `lockedTargets` is the transaction's post-lock target read; each check reuses
 * it when it asks for the same parent-edge strictness and resolves again
 * otherwise.
 */
export async function resolveSyncContentKeyBundle(input: {
  readonly createdBundle?: StoredDocumentContentKeyBundle | undefined;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly lockedTargets: DocumentKekTargetsRead;
  readonly persistMetadataRefresh?: boolean | undefined;
  readonly request: DocumentSyncRequest;
  readonly userId?: string | undefined;
}): Promise<ResolvedSyncContentKeyBundle> {
  if (input.request.contentKeyBundle) {
    return storeIncomingSyncContentKeyBundle({
      bundle: input.request.contentKeyBundle,
      createdBundle: input.createdBundle,
      documentId: input.documentId,
      executor: input.executor,
      lockedTargets: input.lockedTargets,
      request: input.request,
      userId: input.userId,
    });
  }

  try {
    return {
      contentKeyBundle: await requireAndRefreshCurrentDocumentContentKeyBundle({
        documentId: input.documentId,
        contentKeyEpoch: input.request.contentKeyEpoch,
        expectedLinkSetManifestHash: input.request.expectedLinkSetManifestHash,
        expectedTargetHash: input.request.expectedTargetHash,
        executor: input.executor,
        allowHistoricalParentEpochs: input.request.outgoingUpdates.length === 0,
        resolvedTargets: input.lockedTargets,
        createdBundle: input.createdBundle,
        persistMetadataRefresh: input.persistMetadataRefresh,
      }),
      servedStaleBundle: false,
    };
  } catch (error) {
    // Reads must never be bricked by key-wrapping staleness: after a revoke
    // rotates a linked container's KEK, the stored bundle cannot be carried
    // forward server-side, but a reader synced to that exact bundle can still
    // pull with it. Staleness only gates writes (which heal the bundle by
    // carrying a re-wrapped one at the next content-key epoch).
    if (
      input.request.outgoingUpdates.length > 0 ||
      !isStaleSyncStateError(error)
    ) {
      throw error;
    }

    const storedBundle = await getDocumentContentKeyBundle(
      input.documentId,
      input.request.contentKeyEpoch,
      input.executor,
    );
    // Tolerate only the LATEST stored bundle: once a heal advances the epoch,
    // a reader holding superseded expectations has a healthy upgrade path (the
    // coded stale 409 routes it to the healed projection), and serving the
    // superseded pair would keep it pinned to pre-heal state instead.
    if (
      !storedBundle ||
      storedBundle.contentKeyEpoch !==
        (await getLatestDocumentContentKeyEpoch(
          input.documentId,
          input.executor,
        )) ||
      storedBundle.linkSetManifestHash !==
        input.request.expectedLinkSetManifestHash ||
      storedBundle.targetHash !== input.request.expectedTargetHash
    ) {
      throw error;
    }

    return { contentKeyBundle: storedBundle, servedStaleBundle: true };
  }
}
