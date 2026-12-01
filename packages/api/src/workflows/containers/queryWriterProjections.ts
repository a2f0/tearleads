import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  type AccessManifestBundleWireResponse,
  CONTAINER_NOT_FOUND_ERROR_CODE,
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  type ContainerKeyingPathResponse,
  type ContainerWriterProjectionBatchFailure,
  type ContainerWriterProjectionBatchItemInput,
  DOCUMENT_PROJECTION_ERROR_CODES,
  type DocumentWriterProjectionBatchFailure,
  DocumentWriterProjectionBatchFailureSchema,
  type DocumentWriterProjectionResponse,
  type ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationInTransaction } from "../../access/write/documentManifestObservationStore";
import { loadObservedDocumentManifestBundle } from "../documents/documentManifestBundle";
import {
  DocumentWriterProjectionError,
  resolveDocumentWriterProjectionWithoutPolicyEvidence,
} from "../documents/writerProjection";
import { runPrincipalHistoryTransaction } from "../principals/principalHistoryTransaction";
import { loadProjectionPolicyEvidence } from "../principals/projectionPolicyEvidence";
import { projectionPolicyReferences } from "../principals/projectionPolicyReferences";
import { PrincipalPolicyError } from "../principals/shared";
import {
  buildContainerKeyingPathFromAccess,
  type ContainerAccessProjection,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjectionBatch,
} from "./writerProjection";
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

function fromDocumentProjectionError(
  error: DocumentWriterProjectionError,
): DocumentWriterProjectionBatchFailure | null {
  if (error.status !== 403 && error.status !== 404 && error.status !== 409) {
    return null;
  }
  const parsed = DocumentWriterProjectionBatchFailureSchema.safeParse({
    ...(error.code === undefined ? {} : { code: error.code }),
    error: error.message,
    status: error.status,
  });
  return parsed.success
    ? parsed.data
    : { error: error.message, status: error.status };
}

function fromContainerProjectionError(
  error: ContainerWriterProjectionError,
): DocumentWriterProjectionBatchFailure | null {
  const status = error.status === 404 ? 409 : error.status;
  if (status !== 403 && status !== 409) return null;
  const code =
    error.status === 404
      ? DOCUMENT_PROJECTION_ERROR_CODES.containerUnavailable
      : error.status === 409
        ? DOCUMENT_PROJECTION_ERROR_CODES.containerConflict
        : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    error: error.message,
    status,
  };
}

export function toDocumentBatchFailure(
  error: unknown,
): DocumentWriterProjectionBatchFailure | null {
  if (error instanceof PrincipalPolicyError && error.status !== 500) {
    const status = error.status === 404 ? 409 : error.status;
    return status === 403 || status === 409
      ? { error: error.message, status }
      : null;
  }
  if (error instanceof DocumentWriterProjectionError) {
    return fromDocumentProjectionError(error);
  }
  if (error instanceof ContainerWriterProjectionError) {
    return fromContainerProjectionError(error);
  }
  return null;
}

async function resolveBoundMetadataDocument(input: {
  readonly access: ContainerAccessProjection;
  readonly containerId: string;
  readonly containerPath: ContainerKeyingPathResponse;
  readonly context: ContainerWriterProjectionContext;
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
      await recordDocumentManifestObservationInTransaction(input.tx, {
        documentId: metadataDocumentId,
        manifestHash: projection.documentManifest.manifestHash,
        userId: input.userId,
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

interface OrgEvidenceAcc {
  readonly bundles: AccessManifestBundleWireResponse[];
  readonly groupObjectIds: Map<string, string>;
  readonly primaryObjectId: string;
}

function recordOrgBundles(
  byOrg: Map<string, OrgEvidenceAcc>,
  organizationId: string,
  objectId: string,
  bundles: readonly AccessManifestBundleWireResponse[],
): void {
  let acc = byOrg.get(organizationId);
  if (!acc) {
    acc = {
      bundles: [],
      groupObjectIds: new Map(),
      primaryObjectId: objectId,
    };
    byOrg.set(organizationId, acc);
  }
  acc.bundles.push(...bundles);
  for (const ref of projectionPolicyReferences(bundles, organizationId)) {
    if (
      ref.principalType === "group" &&
      !acc.groupObjectIds.has(ref.principalId)
    ) {
      acc.groupObjectIds.set(ref.principalId, objectId);
    }
  }
}

async function resolveContainerOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, OrgEvidenceAcc>;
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
  const policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  > = {};
  const failedOrgErrors = new Map<string, string>();
  for (const [organizationId, acc] of input.byOrg) {
    try {
      policyEvidenceByOrganization[organizationId] =
        await loadProjectionPolicyEvidence({
          bundles: acc.bundles,
          executor: input.tx,
          objectIdByGroupId: acc.groupObjectIds,
          scope: {
            objectId: acc.primaryObjectId,
            objectKind: "container",
            organizationId,
            userId: input.userId,
          },
        });
    } catch (error) {
      if (error instanceof PrincipalPolicyError && error.status !== 500) {
        failedOrgErrors.set(organizationId, error.message);
        continue;
      }
      throw error;
    }
  }
  const results: ContainerWriterProjectionBatchItemInput[] = input.items.map(
    (item) => {
      if ("failure" in item) return item;
      const orgError = failedOrgErrors.get(item.projection.organizationId);
      return orgError === undefined
        ? item
        : {
            containerId: item.containerId,
            failure: {
              code: "container_projection_state_invalid",
              error: orgError,
              status: 409,
            },
          };
    },
  );
  return { policyEvidenceByOrganization, results };
}

async function resolveSingleContainerBatchItem(input: {
  readonly accessResult:
    | PromiseSettledResult<ContainerAccessProjection>
    | undefined;
  readonly byOrg: Map<string, OrgEvidenceAcc>;
  readonly containerId: string;
  readonly context: ContainerWriterProjectionContext;
  readonly includeMetadataDocument?: boolean | undefined;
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
    return { containerId, failure };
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
          tx: input.tx,
          userId: input.userId,
        })
      : {};
    const metaDoc = metaOutcome.metadataDocument;
    recordOrgBundles(input.byOrg, containerPath.organizationId, containerId, [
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
    ]);
    return { containerId, projection: containerPath, ...metaOutcome };
  } catch (error) {
    if (error instanceof ContainerWriterProjectionError) {
      const failure = toContainerBatchFailure(error);
      if (failure) return { containerId, failure };
    }
    throw error;
  }
}

export async function runQueryContainerWriterProjectionsWorkflow(
  db: ApiDatabase,
  input: {
    readonly containerIds: readonly string[];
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
      const rawItems: ContainerWriterProjectionBatchItemInput[] = [];
      const byOrg = new Map<string, OrgEvidenceAcc>();

      for (const containerId of input.containerIds) {
        rawItems.push(
          await resolveSingleContainerBatchItem({
            accessResult: accessByContainerId.get(containerId),
            byOrg,
            containerId,
            context,
            includeMetadataDocument: input.includeMetadataDocument,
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
      return { markers: context.verificationMarkers, ...resolved };
    });
  await flushVerificationMarkersAfterRead(markers, db);
  return { policyEvidenceByOrganization, results };
}
