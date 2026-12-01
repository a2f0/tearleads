import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  DocumentWriterProjectionBatchItemInput,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationInTransaction } from "../../access/write/documentManifestObservationStore";
import { toDocumentBatchFailure } from "../containers/queryWriterProjections";
import { createContainerWriterProjectionContext } from "../containers/writerProjection";
import { flushVerificationMarkersAfterRead } from "../containers/writerProjection/verificationMarkers";
import {
  type BatchOrgEvidenceAcc,
  loadBatchOrgPolicyEvidence,
  recordBatchOrgBundles,
} from "../principals/batchOrgPolicyEvidence";
import { runPrincipalHistoryTransaction } from "../principals/principalHistoryTransaction";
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

      for (const documentId of input.documentIds) {
        try {
          const { bundle: documentManifest, observed } =
            await loadObservedDocumentManifestBundle(
              tx,
              documentId,
              input.userId,
              containerProjectionContext.verificationMarkers,
            );
          const { organizationId, projection } =
            await resolveDocumentWriterProjectionWithoutPolicyEvidence({
              containerProjectionContext,
              documentId,
              documentManifest,
              executor: tx,
              userId: input.userId,
            });
          if (!observed) {
            await recordDocumentManifestObservationInTransaction(tx, {
              documentId,
              manifestHash: projection.documentManifest.manifestHash,
              userId: input.userId,
            });
          }
          recordBatchOrgBundles(byOrg, organizationId, documentId, [
            projection.documentManifest,
            ...projection.documentManifestHistory,
            ...projection.documentManifestContainerPaths.flat(),
            ...projection.documentContainerManifestHistory,
            ...projection.authorizingContainerPaths.flatMap((path) => [
              ...path.path,
              ...path.containerKeks.flatMap(
                (kek) => kek.containerManifestHistory,
              ),
            ]),
          ]);
          rawItems.push({ documentId, organizationId, projection });
        } catch (error) {
          const failure = toDocumentBatchFailure(error);
          if (!failure) throw error;
          rawItems.push({ documentId, failure });
        }
      }

      const resolved = await resolveDocumentOrgPolicyEvidence({
        byOrg,
        items: rawItems,
        tx,
        userId: input.userId,
      });
      return {
        markers: containerProjectionContext.verificationMarkers,
        ...resolved,
      };
    });
  await flushVerificationMarkersAfterRead(markers, db);
  return { policyEvidenceByOrganization, results };
}
