import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  DocumentWriterProjectionBatchItemInput,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationInTransaction } from "../../access/write/documentManifestObservationStore";
import {
  type ContainerWriterProjectionContext,
  createContainerWriterProjectionContext,
} from "../containers/writerProjection";
import { flushVerificationMarkersAfterRead } from "../containers/writerProjection/verificationMarkers";
import {
  type BatchOrgEvidenceAcc,
  loadBatchOrgPolicyEvidence,
  recordBatchOrgBundles,
} from "../principals/batchOrgPolicyEvidence";
import { runPrincipalHistoryTransaction } from "../principals/principalHistoryTransaction";
import { toDocumentBatchFailure } from "./documentBatchFailure";
import { loadObservedDocumentManifestBundle } from "./documentManifestBundle";
import { resolveDocumentWriterProjectionWithoutPolicyEvidence } from "./writerProjection";

async function resolveDocumentOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly items: DocumentWriterProjectionBatchItemInput[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: DocumentWriterProjectionBatchItemInput[];
}> {
  const { failedOrgs, policyEvidenceByOrganization } =
    await loadBatchOrgPolicyEvidence({
      byOrg: input.byOrg,
      objectKind: "document",
      tx: input.tx,
      userId: input.userId,
    });
  const results = input.items.map((item) => {
    if ("failure" in item) return item;
    const orgFailure = failedOrgs.get(item.organizationId);
    return orgFailure === undefined
      ? item
      : { documentId: item.documentId, failure: orgFailure };
  });
  return { policyEvidenceByOrganization, results };
}

async function resolveSingleDocumentBatchItem(input: {
  readonly byOrg: Map<string, BatchOrgEvidenceAcc>;
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly pendingObservations: Map<string, string>;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<DocumentWriterProjectionBatchItemInput> {
  const { containerProjectionContext, documentId, tx, userId } = input;
  try {
    const { bundle: documentManifest, observed } =
      await loadObservedDocumentManifestBundle(
        tx,
        documentId,
        userId,
        containerProjectionContext.verificationMarkers,
      );
    const { organizationId, projection } =
      await resolveDocumentWriterProjectionWithoutPolicyEvidence({
        containerProjectionContext,
        documentId,
        documentManifest,
        executor: tx,
        userId,
      });
    if (!observed) {
      input.pendingObservations.set(
        documentId,
        projection.documentManifest.manifestHash,
      );
    }
    recordBatchOrgBundles(input.byOrg, organizationId, documentId, [
      projection.documentManifest,
      ...projection.documentManifestHistory,
      ...projection.documentManifestContainerPaths.flat(),
      ...projection.documentContainerManifestHistory,
      ...projection.authorizingContainerPaths.flatMap((path) => [
        ...path.path,
        ...path.containerKeks.flatMap((kek) => kek.containerManifestHistory),
      ]),
      ...(projection.linkedContainerPublicPaths?.flatMap(
        (entry) => entry.path,
      ) ?? []),
    ]);
    return { documentId, organizationId, projection };
  } catch (error) {
    const failure = toDocumentBatchFailure(error);
    if (!failure) throw error;
    return { documentId, failure };
  }
}

export async function runQueryDocumentWriterProjectionsWorkflow(
  db: ApiDatabase,
  input: {
    readonly documentIds: readonly string[];
    readonly userId: string;
  },
): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: DocumentWriterProjectionBatchItemInput[];
}> {
  const { markers, policyEvidenceByOrganization, results } =
    await runPrincipalHistoryTransaction(db, async (tx) => {
      const containerProjectionContext =
        createContainerWriterProjectionContext(tx);
      const rawItems: DocumentWriterProjectionBatchItemInput[] = [];
      const byOrg = new Map<string, BatchOrgEvidenceAcc>();
      const pendingObservations = new Map<string, string>();

      for (const documentId of input.documentIds) {
        rawItems.push(
          await resolveSingleDocumentBatchItem({
            byOrg,
            containerProjectionContext,
            documentId,
            pendingObservations,
            tx,
            userId: input.userId,
          }),
        );
      }

      const resolved = await resolveDocumentOrgPolicyEvidence({
        byOrg,
        items: rawItems,
        tx,
        userId: input.userId,
      });
      for (const item of resolved.results) {
        if ("failure" in item) continue;
        const manifestHash = pendingObservations.get(item.documentId);
        if (manifestHash !== undefined) {
          await recordDocumentManifestObservationInTransaction(tx, {
            documentId: item.documentId,
            manifestHash,
            userId: input.userId,
          });
        }
      }
      return {
        markers: containerProjectionContext.verificationMarkers,
        ...resolved,
      };
    });
  await flushVerificationMarkersAfterRead(markers, db);
  return { policyEvidenceByOrganization, results };
}
