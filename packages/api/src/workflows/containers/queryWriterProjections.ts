import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  type ContainerKeyingPathResponse,
  type ContainerWriterProjectionBatchFailure,
  type ContainerWriterProjectionBatchItemInput,
  type DocumentWriterProjectionBatchFailure,
  type DocumentWriterProjectionResponse,
  type ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationsInTransaction } from "../../access/write/documentManifestObservationStore";
import { toDocumentBatchFailure } from "../documents/documentBatchFailure";
import { loadObservedDocumentManifestBundle } from "../documents/documentManifestBundle";
import {
  DocumentWriterProjectionError,
  resolveDocumentWriterProjectionWithoutPolicyEvidence,
} from "../documents/writerProjection";
import {
  prefetchDocumentContentKeys,
  prefetchDocumentKekTargets,
  prefetchDocumentProjectionHeads,
} from "../documents/writerProjectionPrefetch";
import { runPrincipalHistoryTransaction } from "../principals/history/principalHistoryTransaction";
import {
  type BatchOrgEvidenceAcc,
  loadBatchOrgPolicyEvidence,
  recordBatchOrgBundles,
  recordBatchOrgDeletion,
} from "../principals/projection/batchOrgPolicyEvidence";
import { loadContainerDeletionProof } from "./containerDeletionProof";
import {
  buildContainerKeyingPathFromAccess,
  type ContainerAccessProjection,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjectionBatch,
} from "./writerProjection";
import { prefetchVerifiedContainerKeyingPaths } from "./writerProjection/keyingPrefetch";
import { flushVerificationMarkersAfterRead } from "./writerProjection/verificationMarkers";

function toContainerBatchFailure(
  error: ContainerWriterProjectionError,
): ContainerWriterProjectionBatchFailure | null {
  if (error.status !== 403 && error.status !== 404 && error.status !== 409) {
    return null;
  }
  const code =
    error.status === 404 && error.code === CONTAINER_NOT_FOUND_ERROR_CODE
      ? ("container_not_found" as const)
      : error.status === 409 &&
          error.code === CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE
        ? ("container_projection_state_invalid" as const)
        : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    error: error.message,
    status: error.status,
  };
}

function batchItemFailure(
  containerId: string,
  error: unknown,
): ContainerWriterProjectionBatchItemInput {
  if (error instanceof ContainerWriterProjectionError) {
    const failure = toContainerBatchFailure(error);
    if (failure) return { containerId, failure };
  }
  throw error;
}

async function resolveBoundMetadataDocument(input: {
  readonly access: ContainerAccessProjection;
  readonly containerId: string;
  readonly containerPath: ContainerKeyingPathResponse;
  readonly context: ContainerWriterProjectionContext;
  readonly pendingObservations: Map<
    string,
    { readonly documentId: string; readonly manifestHash: string }
  >;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly metadataDocument?: Omit<
    DocumentWriterProjectionResponse,
    "authorizingContainerPaths" | "policyEvidence"
  >;
  readonly metadataDocumentFailure?: DocumentWriterProjectionBatchFailure;
}> {
  const targetManifest = input.access.verifiedPath.at(-1);
  const metadataDocumentId = targetManifest?.state.metadataDocumentId;
  if (!targetManifest || !metadataDocumentId) {
    return {
      metadataDocumentFailure: {
        error: "Container metadata document is unavailable",
        status: 409,
      },
    };
  }
  try {
    const { bundle: documentManifest, observed } =
      await loadObservedDocumentManifestBundle(
        input.tx,
        metadataDocumentId,
        input.userId,
        input.context.verificationMarkers,
        input.context.documentReads.headByDocumentId.get(metadataDocumentId),
      );
    const { organizationId, projection } =
      await resolveDocumentWriterProjectionWithoutPolicyEvidence({
        authorizingContainerPathsOverride: [input.containerPath],
        containerProjectionContext: input.context,
        documentId: metadataDocumentId,
        documentManifest,
        expectedSingleLinkedContainerId: input.containerId,
        executor: input.tx,
        userId: input.userId,
      });
    if (organizationId !== targetManifest.state.organizationId) {
      throw new DocumentWriterProjectionError(
        "Container metadata document organization mismatch",
        409,
      );
    }
    if (!observed) {
      input.pendingObservations.set(input.containerId, {
        documentId: metadataDocumentId,
        manifestHash: projection.documentManifest.manifestHash,
      });
    }
    const { authorizingContainerPaths: _unused, ...compact } = projection;
    return { metadataDocument: compact };
  } catch (error) {
    const failure = toDocumentBatchFailure(error);
    if (!failure) throw error;
    const normalizedFailure: DocumentWriterProjectionBatchFailure =
      failure.status === 404 && failure.code === undefined
        ? { ...failure, code: "document_not_found" }
        : failure;
    return { metadataDocumentFailure: normalizedFailure };
  }
}

async function resolveContainerOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly items: ContainerWriterProjectionBatchItemInput[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: ContainerWriterProjectionBatchItemInput[];
}> {
  const { failedOrgs, policyEvidenceByOrganization } =
    await loadBatchOrgPolicyEvidence({
      byOrg: input.byOrg,
      objectKind: "container",
      tx: input.tx,
      userId: input.userId,
    });
  const results: ContainerWriterProjectionBatchItemInput[] = input.items.map(
    (item) => {
      const { organizationId } =
        "failure" in item ? (item.deletion ?? {}) : item.projection;
      const orgFailure =
        organizationId === undefined
          ? undefined
          : failedOrgs.get(organizationId);
      return orgFailure === undefined
        ? item
        : { containerId: item.containerId, failure: orgFailure };
    },
  );
  return { policyEvidenceByOrganization, results };
}

async function resolveUnreadableContainerBatchItem(input: {
  readonly byOrg: Map<string, BatchOrgEvidenceAcc>;
  readonly containerId: string;
  readonly failure: ContainerWriterProjectionBatchFailure;
  readonly includeDeletionProofs?: boolean | undefined;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<ContainerWriterProjectionBatchItemInput> {
  const { containerId, failure } = input;
  const deletion =
    input.includeDeletionProofs &&
    failure.code === CONTAINER_NOT_FOUND_ERROR_CODE
      ? await loadContainerDeletionProof({
          containerId,
          executor: input.tx,
          userId: input.userId,
        })
      : null;
  if (!deletion) return { containerId, failure };
  recordBatchOrgDeletion(input.byOrg, containerId, deletion);
  return { containerId, deletion, failure };
}

async function resolveSingleContainerBatchItem(input: {
  readonly accessResult:
    | PromiseSettledResult<ContainerAccessProjection>
    | undefined;
  readonly byOrg: Map<string, BatchOrgEvidenceAcc>;
  readonly containerId: string;
  readonly context: ContainerWriterProjectionContext;
  readonly includeDeletionProofs?: boolean | undefined;
  readonly includeMetadataDocument?: boolean | undefined;
  readonly pendingObservations: Map<
    string,
    { readonly documentId: string; readonly manifestHash: string }
  >;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<ContainerWriterProjectionBatchItemInput> {
  const { accessResult, containerId, context } = input;
  if (!accessResult) {
    return {
      containerId,
      failure: {
        code: CONTAINER_NOT_FOUND_ERROR_CODE,
        error: "Container not found",
        status: 404,
      },
    };
  }
  if (accessResult.status === "rejected") {
    const failure = toContainerBatchFailure(accessResult.reason);
    if (!failure) throw accessResult.reason;
    try {
      return await resolveUnreadableContainerBatchItem({ ...input, failure });
    } catch (error) {
      return batchItemFailure(containerId, error);
    }
  }
  try {
    const containerPath = await buildContainerKeyingPathFromAccess({
      access: accessResult.value,
      containerId,
      context,
    });
    const metaOutcome = input.includeMetadataDocument
      ? await resolveBoundMetadataDocument({
          access: accessResult.value,
          containerId,
          containerPath,
          context,
          pendingObservations: input.pendingObservations,
          tx: input.tx,
          userId: input.userId,
        })
      : {};
    const metaDoc = metaOutcome.metadataDocument;
    recordBatchOrgBundles(
      input.byOrg,
      containerPath.organizationId,
      containerId,
      [
        ...containerPath.path,
        ...containerPath.containerKeks.flatMap(
          (kek) => kek.containerManifestHistory,
        ),
        ...(metaDoc
          ? [
              metaDoc.documentManifest,
              ...metaDoc.documentManifestHistory,
              ...metaDoc.documentContainerManifestHistory,
              ...metaDoc.documentManifestContainerPaths.flat(),
            ]
          : []),
      ],
    );
    return { containerId, projection: containerPath, ...metaOutcome };
  } catch (error) {
    return batchItemFailure(containerId, error);
  }
}

/**
 * Reads, once for the whole batch, the rows each readable container's walk
 * would read for itself: the KEK epochs, wraps, and retained lineage of every
 * verified path, then the bound metadata documents' heads, KEK targets,
 * content-key bundles, and write dependencies. The requester already has
 * access to every container whose rows are read here.
 */
async function prefetchReadableContainerRows(input: {
  readonly accesses: readonly ContainerAccessProjection[];
  readonly context: ContainerWriterProjectionContext;
  readonly includeMetadataDocument: boolean;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<void> {
  const { accesses, context, tx } = input;
  await prefetchVerifiedContainerKeyingPaths(
    context,
    accesses.flatMap((access) => access.verifiedPath),
  );
  if (!input.includeMetadataDocument) return;
  const metadataDocumentIds = accesses.flatMap((access) => {
    const documentId = access.verifiedPath.at(-1)?.state.metadataDocumentId;
    return documentId ? [documentId] : [];
  });
  const headed = await prefetchDocumentProjectionHeads(
    context,
    tx,
    metadataDocumentIds,
    input.userId,
  );
  await prefetchDocumentKekTargets(context, tx, headed);
  await prefetchDocumentContentKeys(context, tx, headed);
}

export async function runQueryContainerWriterProjectionsWorkflow(
  db: ApiDatabase,
  input: {
    readonly containerIds: readonly string[];
    readonly includeDeletionProofs?: boolean | undefined;
    readonly includeMetadataDocument?: boolean | undefined;
    readonly userId: string;
  },
): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: ContainerWriterProjectionBatchItemInput[];
}> {
  const { markers, policyEvidenceByOrganization, results } =
    await runPrincipalHistoryTransaction(db, async (tx) => {
      const context = createContainerWriterProjectionContext(tx);
      const accessByContainerId = await resolveContainerAccessProjectionBatch({
        containerIds: input.containerIds,
        context,
        executor: tx,
        minimumAccessLevel: "read",
        userId: input.userId,
      });
      await prefetchReadableContainerRows({
        accesses: Array.from(accessByContainerId.values(), (result) =>
          result.status === "fulfilled" ? [result.value] : [],
        ).flat(),
        context,
        includeMetadataDocument: input.includeMetadataDocument === true,
        tx,
        userId: input.userId,
      });
      const rawItems: ContainerWriterProjectionBatchItemInput[] = [];
      const byOrg = new Map<string, BatchOrgEvidenceAcc>();
      const pendingObservations = new Map<
        string,
        { readonly documentId: string; readonly manifestHash: string }
      >();

      // Resolve sequentially: the batch shares one transaction connection, so
      // concurrent queries would only contend on that single pg client.
      for (const containerId of input.containerIds) {
        rawItems.push(
          await resolveSingleContainerBatchItem({
            accessResult: accessByContainerId.get(containerId),
            byOrg,
            containerId,
            context,
            includeDeletionProofs: input.includeDeletionProofs,
            includeMetadataDocument: input.includeMetadataDocument,
            pendingObservations,
            tx,
            userId: input.userId,
          }),
        );
      }

      const resolved = await resolveContainerOrgPolicyEvidence({
        byOrg,
        items: rawItems,
        tx,
        userId: input.userId,
      });
      await recordDocumentManifestObservationsInTransaction(
        tx,
        resolved.results.flatMap((item) => {
          if ("failure" in item || !item.metadataDocument) return [];
          const obs = pendingObservations.get(item.containerId);
          return obs ? [{ ...obs, userId: input.userId }] : [];
        }),
      );
      return { markers: context.verificationMarkers, ...resolved };
    });
  await flushVerificationMarkersAfterRead(markers, db);
  return { policyEvidenceByOrganization, results };
}
