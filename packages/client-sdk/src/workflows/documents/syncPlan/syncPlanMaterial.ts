import type {
  VerifiedContainerAccessManifest,
  VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { documentKekTargetsFromContentKeyBundle } from "@tearleads/validators/response";
import { assertDocumentKekPathsCurrent } from "../../../data/documents/shared/containerKek/containerKekCurrency";
import type { DocumentDekLogApi } from "../../../data/documents/shared/documentDek";
import {
  assertDocumentWriterProjectionConsistent,
  authorizingContainerPathRefs,
  ContainerKekHistoryUnavailableError,
  collectContainerKeksForDocumentSync,
  DocumentHistoryUnavailableError,
  unwrapDocumentContentKeyFromBundle,
} from "../../../data/documents/shared/projection";
import type { ProjectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { assertDocumentManifestBundleConsistent } from "../../../data/documents/shared/readers";
import { selectDocumentSyncOutgoingBatch } from "../../../data/documents/shared/sync/documentSyncOutgoingBatch";
import type {
  BuildDocumentSyncPlanInput,
  MaterializedDocumentSyncPlan,
} from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  type DocumentSyncTraceEmitter,
  traceHealBlocked,
  traceStaleBundle,
  traceStaleRead,
} from "../sync/syncTrace";
import { prepareDocumentOutgoingUpdates } from "./syncContentKeys";
import { buildDocumentSyncPlan } from "./syncPlanIdentity";
import { finalizeMaterializedDocumentSyncPlan } from "./syncPlanProjection";
import {
  type ResolvedSyncPlanContentMaterial,
  resolveStaleHealMaterial,
  type SyncPlanContext,
} from "./syncStaleHealMaterial";

/**
 * Resolves the content material a sync plan encrypts and carries. A stale
 * bundle names predecessor KEK targets while the document's current targets
 * name successor epochs, so it splits by intent: a write-bearing pass heals
 * the document with a FRESH content key at the next epoch, carrying its
 * signed bundle, predecessor bridge, and sealed DEK keyring, while a read-only
 * pass keeps the stale pair and unwraps it through predecessor KEKs so the
 * server can settle a complete pull.
 */
/**
 * The manifest bundle a stale read-only plan must pair with: the one the
 * stale content-key bundle actually references. A stale bundle normally
 * still carries the current link-set manifest hash (KEK rotations do not
 * advance the document manifest), but the projection consistency check
 * defensively admits a bundle lagging the head as long as it appears in the
 * manifest history — pair with that historical bundle so the plan's own
 * identity checks hold.
 */
function staleBundleDocumentManifest(
  writerProjection: DocumentWriterProjectionResponse,
): AccessManifestBundleWireResponse {
  const { contentKeyBundle, documentManifest } = writerProjection;
  if (contentKeyBundle.linkSetManifestHash === documentManifest.manifestHash) {
    return documentManifest;
  }
  const historicalManifest = writerProjection.documentManifestHistory.find(
    (bundle) => bundle.manifestHash === contentKeyBundle.linkSetManifestHash,
  );
  if (!historicalManifest) {
    throw new Error(
      "Document stale bundle manifest is missing from the projection history",
    );
  }
  return historicalManifest;
}

async function resolveSyncPlanContentMaterial(
  input: Parameters<typeof buildMaterializedDocumentSyncPlan>[0],
  context: SyncPlanContext,
): Promise<ResolvedSyncPlanContentMaterial> {
  const { collectedKeks } = context;
  const allPendingUpdates = input.pendingUpdates ?? [];
  if (allPendingUpdates.length > 0) {
    assertDocumentKekPathsCurrent(input.writerProjection);
  }
  const staleContentKeyBundle =
    input.writerProjection.contentKeyBundleStale === true;

  if (staleContentKeyBundle && allPendingUpdates.length > 0) {
    traceStaleBundle(input.onSyncTrace, {
      documentId: input.writerProjection.documentId,
      epoch: input.writerProjection.contentKeyBundle.contentKeyEpoch,
      pending: allPendingUpdates.length,
    });
    return resolveStaleHealMaterial(input, allPendingUpdates, context);
  }

  const pendingUpdates = selectDocumentSyncOutgoingBatch(allPendingUpdates);

  if (staleContentKeyBundle) {
    traceStaleRead(input.onSyncTrace, {
      documentId: input.writerProjection.documentId,
      epoch: input.writerProjection.contentKeyBundle.contentKeyEpoch,
    });
    // Current access includes every predecessor KEK. If damaged history makes
    // this old bundle unreachable, preserve the bridge-integrity failure: this
    // read actually needs that historical epoch and cannot safely continue.
    let staleContentKey: Uint8Array;
    try {
      staleContentKey = await unwrapDocumentContentKeyFromBundle(
        input.writerProjection.contentKeyBundle,
        input.writerProjection.documentId,
        collectedKeks.keksByEpochId,
        collectedKeks.predecessorFailuresByEpochId,
        collectedKeks.unattributedPredecessorFailuresByContainerId,
      );
    } catch (error) {
      if (
        error instanceof DocumentHistoryUnavailableError &&
        (input.historyVerification !== true ||
          !(error.historyCause instanceof ContainerKekHistoryUnavailableError))
      ) {
        throw error;
      }
      // A stale bundle can predate the requester's current authorizing links.
      // Keep the read-only pass alive; served updates that need this absent key
      // remain undecryptable until a spanning member heals the bundle.
      staleContentKey = new Uint8Array();
    }
    return {
      contentKey: staleContentKey,
      contentKeyBundle: input.writerProjection.contentKeyBundle,
      documentKekTargets: documentKekTargetsFromContentKeyBundle(
        input.writerProjection.contentKeyBundle,
      ),
      documentManifest: staleBundleDocumentManifest(input.writerProjection),
      healedStaleContentKeyBundle: false,
      pendingUpdates,
    };
  }

  return {
    contentKey: await unwrapDocumentContentKeyFromBundle(
      input.writerProjection.contentKeyBundle,
      input.writerProjection.documentId,
      collectedKeks.keksByEpochId,
      collectedKeks.predecessorFailuresByEpochId,
      collectedKeks.unattributedPredecessorFailuresByContainerId,
    ),
    contentKeyBundle: input.writerProjection.contentKeyBundle,
    documentKekTargets: input.writerProjection.documentKekTargets,
    documentManifest: input.writerProjection.documentManifest,
    healedStaleContentKeyBundle: false,
    pendingUpdates,
  };
}

export async function buildMaterializedDocumentSyncPlan(
  input: {
    author: DocumentCreateAuthor;
    containerRekeys?: BuildDocumentSyncPlanInput["containerRekeys"];
    /** Optional DEK-log port for wrap-backstop recovery when a keyring is damaged. */
    dekLogApi?: DocumentDekLogApi | undefined;
    execSql?: ExecSql | undefined;
    historyVerification?: boolean | undefined;
    inlineRekeyCommitId?: string | undefined;
    localVersionVector: string | null;
    maxPageUpdates?: number | undefined;
    minLsn?: string | undefined;
    processedThroughUpdateId?: string | undefined;
    pullCursor?: string | undefined;
    /** Clipboard-safe trace sink (see syncTrace.ts); never receives content. */
    onSyncTrace?: DocumentSyncTraceEmitter | undefined;
    pendingUpdates?: readonly PendingUpdateRecord[] | undefined;
    persistVerificationCheckpoints?: boolean | undefined;
    signedAt?: string | undefined;
    targetSecretKey: UnwrapSecretKey;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<MaterializedDocumentSyncPlan> {
  // Reuse verification across consistency and unwrap passes; unwrap still
  // binds the key material independently.
  const verifiedByHash = new Map<string, VerifiedContainerAccessManifest>();
  const principalPolicyCache = new Map<string, VerifiedPrincipalPolicy>();
  let writerAuthorization: DocumentWriterProjectionAuthorization | undefined;
  await assertDocumentWriterProjectionConsistent(input.writerProjection, {
    allowStaleContentKeyBundle: true,
    execSql: input.execSql,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    onVerifiedAuthorization: (authorization) => {
      writerAuthorization = authorization;
    },
    principalPolicyCache,
    verifiedByHash,
    ...projectionVerificationOptions(input),
  });
  const collectedKeks = await collectContainerKeksForDocumentSync({
    execSql: input.execSql,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    principalPolicyCache,
    secretKey: input.targetSecretKey,
    verifiedByHash,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  const manifestIdentity = await assertDocumentManifestBundleConsistent({
    bundle: input.writerProjection.documentManifest,
    label: "Document sync manifest",
  });
  const signing = {
    organizationId: manifestIdentity.organizationId,
    signedAt: input.signedAt ?? new Date().toISOString(),
  };
  return planResolvedSyncContent(input, {
    collectedKeks,
    signing,
    writerAuthorization,
  });
}

/**
 * Resolve what the plan carries, encrypt and sign it, and hold the request
 * to its byte ceiling.
 */
async function planResolvedSyncContent(
  input: Parameters<typeof buildMaterializedDocumentSyncPlan>[0],
  context: SyncPlanContext,
): Promise<MaterializedDocumentSyncPlan> {
  const { signing } = context;
  const documentId = input.writerProjection.documentId;
  let material: ResolvedSyncPlanContentMaterial;
  try {
    material = await resolveSyncPlanContentMaterial(input, context);
  } catch (error) {
    // Only a stale-bundle HEAL (write-bearing) counts as a blocked recovery;
    // an ordinary pass or a stale READ failing here must not read as one in
    // a support report. Enumerated reason only; unknown errors emit nothing
    // (fail closed).
    if (
      input.writerProjection.contentKeyBundleStale === true &&
      (input.pendingUpdates ?? []).length > 0
    ) {
      traceHealBlocked(input.onSyncTrace, {
        documentId: input.writerProjection.documentId,
        error,
      });
    }
    throw error;
  }
  const {
    contentKey,
    contentKeyBundle,
    documentKekTargets,
    documentManifest,
    pendingUpdates,
  } = material;
  const outgoingUpdates = await prepareDocumentOutgoingUpdates({
    contentKey,
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    documentId,
    organizationId: signing.organizationId,
    pendingUpdates,
  });
  const basePlan = await buildDocumentSyncPlan({
    author: { ...input.author, organizationId: signing.organizationId },
    authorizingContainerPathRefs: authorizingContainerPathRefs(
      input.writerProjection,
    ),
    containerRekeys: input.containerRekeys,
    contentKeyBundle,
    documentId,
    documentKekTargets,
    documentManifest,
    historyVerification: input.historyVerification,
    includeEpochOpeningArtifacts: material.healedStaleContentKeyBundle,
    inlineRekeyCommitId: input.inlineRekeyCommitId,
    localVersionVector: input.localVersionVector,
    maxPageUpdates: input.maxPageUpdates,
    minLsn: input.minLsn,
    outgoingUpdates,
    processedThroughUpdateId: input.processedThroughUpdateId,
    pullCursor: input.pullCursor,
    signedAt: signing.signedAt,
  });
  return finalizeMaterializedDocumentSyncPlan({
    basePlan,
    material,
    writerAuthorization: context.writerAuthorization,
    writerProjection: input.writerProjection,
  });
}
