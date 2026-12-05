import type { HistorySegmentSizes } from "@tearleads/loro";
import type {
  AccessManifestBundleWireResponse,
  DocumentContentKeyBundleResponse,
  DocumentKekTargetsResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import type { DocumentDekLogApi } from "../../../data/documents/shared/documentDek";
import { recoverDocumentDekHistoryFromLog } from "../../../data/documents/shared/documentDek";
import {
  authorizingContainerPathRefs,
  buildRotatedDocumentContentKeyBundle,
  type collectContainerKeksForDocumentSync,
  unwrapDocumentContentKeyFromBundle,
} from "../../../data/documents/shared/projection";
import type { DocumentBaselineStageApi } from "../../../data/documents/shared/sync/baselineStageApi";
import { selectDocumentSyncOutgoingBatch } from "../../../data/documents/shared/sync/documentSyncOutgoingBatch";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import type {
  DocumentWriterProjectionAuthorization,
  ProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { rotationBaselineSigner } from "../baselineStage/rotationBaselineSigner";
import { reusableStagedBaselinePlan } from "../baselineStage/rotationBaselineWriter";
import {
  type DocumentSyncTraceEmitter,
  traceHealPlanned,
} from "../sync/syncTrace";
import {
  type StaleRecoveryBaseline,
  writeStaleRecoveryBaseline,
} from "./staleRecoveryBaseline";

export interface ResolvedSyncPlanContentMaterial {
  contentKey: Uint8Array;
  contentKeyBundle: DocumentContentKeyBundleResponse;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
  healedStaleContentKeyBundle: boolean;
  pendingUpdates: readonly PendingUpdateRecord[];
  /** The baseline a heal sends ahead of its pending updates. */
  rotationBaseline?: StaleRecoveryBaseline;
}

/** What a plan fixes before it resolves the content it carries. */
export interface SyncPlanSigning {
  /** The payload characters a heal's baseline may total to travel whole. */
  readonly inlineBaselineCharacters: number;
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
  readonly baselineStageApi?: Partial<DocumentBaselineStageApi> | undefined;
  readonly buildRotationSnapshot?:
    | (() => Promise<Uint8Array | null>)
    | undefined;
  readonly dekLogApi?: DocumentDekLogApi | undefined;
  readonly execSql?: ExecSql | undefined;
  readonly onSyncTrace?: DocumentSyncTraceEmitter | undefined;
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly rotationBaselineSegmentSizes?: HistorySegmentSizes | undefined;
  readonly stillCurrent?: (() => boolean) | undefined;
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

async function resolveStaleHealWithBaseline(input: {
  readonly buildRotationSnapshot: NonNullable<
    StaleHealPlanInput["buildRotationSnapshot"]
  >;
  readonly contentKey: Uint8Array;
  readonly contentKeyBundle: Awaited<
    ReturnType<typeof buildRotatedDocumentContentKeyBundle>
  >;
  readonly context: SyncPlanContext;
  readonly pendingUpdates: readonly PendingUpdateRecord[];
  readonly planInput: StaleHealPlanInput;
  readonly staleEpoch: number;
  readonly wrap: (
    key: Uint8Array,
  ) => ReturnType<typeof buildRotatedDocumentContentKeyBundle>;
}): Promise<ResolvedSyncPlanContentMaterial> {
  const { context, planInput } = input;
  const { signing } = context;
  let contentKey = input.contentKey;
  let contentKeyBundle = input.contentKeyBundle;
  const held = await reusableStagedBaselinePlan(
    planInput.execSql,
    planInput.writerProjection.documentId,
    contentKeyBundle.contentKeyEpoch,
    contentKeyBundle.targets,
  );
  if (held) {
    contentKey = held.contentKey;
    contentKeyBundle = await input.wrap(contentKey);
  }
  const rotationBaseline = await writeStaleRecoveryBaseline({
    api: planInput.baselineStageApi ?? {},
    buildRotationSnapshot: input.buildRotationSnapshot,
    contentKey,
    contentKeyBundle,
    execSql: planInput.execSql,
    inlineCharacters: signing.inlineBaselineCharacters,
    onSyncTrace: planInput.onSyncTrace,
    organizationId: signing.organizationId,
    segmentSizes: planInput.rotationBaselineSegmentSizes,
    signedAt: signing.signedAt,
    signer: rotationBaselineSigner({
      author: { ...planInput.author, organizationId: signing.organizationId },
      authorizingContainerPathRefs: authorizingContainerPathRefs(
        planInput.writerProjection,
      ),
      contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
      documentId: contentKeyBundle.documentId,
      expectedLinkSetManifestHash: contentKeyBundle.linkSetManifestHash,
      expectedTargetHash: contentKeyBundle.targetHash,
      organizationId: signing.organizationId,
      signedAt: signing.signedAt,
    }),
    stillCurrent: planInput.stillCurrent,
  });
  const selectedPendingUpdates = selectDocumentSyncOutgoingBatch(
    input.pendingUpdates,
    {
      reservedDataCharacters: Math.min(
        MAX_DOCUMENT_SYNC_REQUEST_BYTES,
        rotationBaseline.segments.reduce(
          (sum, segment) => sum + segment.encryptedData.length,
          0,
        ),
      ),
      reservedUpdateCount: rotationBaseline.segments.length,
    },
  );
  traceHealPlanned(planInput.onSyncTrace, {
    documentId: planInput.writerProjection.documentId,
    fromEpoch: input.staleEpoch,
    segments: rotationBaseline.segments.length,
    toEpoch: contentKeyBundle.contentKeyEpoch,
    updates: selectedPendingUpdates.length,
  });
  return {
    contentKey,
    contentKeyBundle,
    documentKekTargets: planInput.writerProjection.documentKekTargets,
    documentManifest: planInput.writerProjection.documentManifest,
    healedStaleContentKeyBundle: true,
    pendingUpdates: selectedPendingUpdates,
    rotationBaseline,
  };
}

export async function resolveStaleHealMaterial(
  input: StaleHealPlanInput,
  pendingUpdates: readonly PendingUpdateRecord[],
  context: SyncPlanContext,
): Promise<ResolvedSyncPlanContentMaterial> {
  const { signing } = context;
  const staleEpoch = input.writerProjection.contentKeyBundle.contentKeyEpoch;
  const priorContentKey = await resolvePriorContentKeyForHeal(input, context);
  const wrap = (key: Uint8Array) =>
    buildRotatedDocumentContentKeyBundle({
      author: input.author,
      contentKey: key,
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
  const contentKey: Uint8Array = crypto.getRandomValues(new Uint8Array(32));
  const contentKeyBundle = await wrap(contentKey);
  // Option C1 (#3588): when no rotation snapshot builder is supplied, heal
  // baseline-free by sealing the predecessor bridge + DEK keyring + writer
  // signature directly into `contentKeyBundle` and sending only pending edits.
  if (!input.buildRotationSnapshot) {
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
  return resolveStaleHealWithBaseline({
    buildRotationSnapshot: input.buildRotationSnapshot,
    contentKey,
    contentKeyBundle,
    context,
    pendingUpdates,
    planInput: input,
    staleEpoch,
    wrap,
  });
}
