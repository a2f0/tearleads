import type {
  AccessManifestBundleWireResponse,
  DocumentContentKeyBundleResponse,
  DocumentKekTargetsResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { DocumentDekLogApi } from "../../../data/documents/shared/documentDek";
import { recoverDocumentDekHistoryFromLog } from "../../../data/documents/shared/documentDek";
import {
  buildRotatedDocumentContentKeyBundle,
  type collectContainerKeksForDocumentSync,
  unwrapDocumentContentKeyFromBundle,
} from "../../../data/documents/shared/projection";
import { selectDocumentSyncOutgoingBatch } from "../../../data/documents/shared/sync/documentSyncOutgoingBatch";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import type {
  DocumentWriterProjectionAuthorization,
  ProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import {
  type DocumentSyncTraceEmitter,
  traceHealPlanned,
} from "../sync/syncTrace";

export interface ResolvedSyncPlanContentMaterial {
  contentKey: Uint8Array;
  contentKeyBundle: DocumentContentKeyBundleResponse;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
  healedStaleContentKeyBundle: boolean;
  pendingUpdates: readonly PendingUpdateRecord[];
}

/** What a plan fixes before it resolves the content it carries. */
export interface SyncPlanSigning {
  readonly organizationId: string;
  readonly signedAt: string;
}

/** What `buildMaterializedDocumentSyncPlan` verified before it plans. */
export interface SyncPlanContext {
  readonly collectedKeks: Awaited<
    ReturnType<typeof collectContainerKeksForDocumentSync>
  >;
  readonly signing: SyncPlanSigning;
  readonly writerAuthorization:
    | DocumentWriterProjectionAuthorization
    | undefined;
}

export interface StaleHealPlanInput {
  readonly author: DocumentCreateAuthor;
  readonly dekLogApi?: DocumentDekLogApi | undefined;
  readonly onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse;
}

async function resolvePriorContentKeyForHeal(
  input: StaleHealPlanInput,
  context: SyncPlanContext,
): Promise<Uint8Array> {
  try {
    return await unwrapDocumentContentKeyFromBundle(
      input.writerProjection.contentKeyBundle,
      input.writerProjection.documentId,
      context.collectedKeks.keksByEpochId,
      context.collectedKeks.predecessorFailuresByEpochId,
      context.collectedKeks.unattributedPredecessorFailuresByContainerId,
    );
  } catch (error) {
    if (!input.dekLogApi) {
      throw error;
    }
    const recovered = await recoverDocumentDekHistoryFromLog({
      apiClient: input.dekLogApi,
      containerKeksByEpochId: context.collectedKeks.keksByEpochId,
      currentBundle: input.writerProjection.contentKeyBundle,
      currentContentKey: null,
      documentId: input.writerProjection.documentId,
      resolveUserKey: input.resolveProjectionUserKey,
      trustedLocalProjection: input.trustedLocalProjection,
      writerAuthorization: context.writerAuthorization,
    });
    const currentEntry = recovered.entriesByEpoch.get(
      input.writerProjection.contentKeyBundle.contentKeyEpoch,
    );
    if (!currentEntry) {
      throw error;
    }
    return currentEntry.keyMaterial;
  }
}

export async function resolveStaleHealMaterial(
  input: StaleHealPlanInput,
  pendingUpdates: readonly PendingUpdateRecord[],
  context: SyncPlanContext,
): Promise<ResolvedSyncPlanContentMaterial> {
  const { signing } = context;
  const staleEpoch = input.writerProjection.contentKeyBundle.contentKeyEpoch;
  const priorContentKey = await resolvePriorContentKeyForHeal(input, context);
  const contentKey: Uint8Array = crypto.getRandomValues(new Uint8Array(32));
  const contentKeyBundle = await buildRotatedDocumentContentKeyBundle({
    author: input.author,
    contentKey,
    dekLogApi: input.dekLogApi,
    knownContainerKeks: context.collectedKeks.keksByEpochId,
    organizationId: signing.organizationId,
    priorContentKey,
    resolveUserKey: input.resolveProjectionUserKey,
    signedAt: signing.signedAt,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: context.writerAuthorization,
    writerProjection: input.writerProjection,
  });
  const selectedPendingUpdates =
    selectDocumentSyncOutgoingBatch(pendingUpdates);
  traceHealPlanned(input.onSyncTrace, {
    documentId: input.writerProjection.documentId,
    fromEpoch: staleEpoch,
    segments: 0,
    toEpoch: contentKeyBundle.contentKeyEpoch,
    updates: selectedPendingUpdates.length,
  });
  return {
    contentKey,
    contentKeyBundle,
    documentKekTargets: input.writerProjection.documentKekTargets,
    documentManifest: input.writerProjection.documentManifest,
    healedStaleContentKeyBundle: true,
    pendingUpdates: selectedPendingUpdates,
  };
}
