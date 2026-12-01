import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionBatchItemInput,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationInTransaction } from "../../access/write/documentManifestObservationStore";
import { toDocumentBatchFailure } from "../containers/queryWriterProjections";
import { createContainerWriterProjectionContext } from "../containers/writerProjection";
import { flushVerificationMarkersAfterRead } from "../containers/writerProjection/verificationMarkers";
import { runPrincipalHistoryTransaction } from "../principals/principalHistoryTransaction";
import { loadProjectionPolicyEvidence } from "../principals/projectionPolicyEvidence";
import { projectionPolicyReferences } from "../principals/projectionPolicyReferences";
import { PrincipalPolicyError } from "../principals/shared";
import { loadObservedDocumentManifestBundle } from "./documentManifestBundle";
import { resolveDocumentWriterProjectionWithoutPolicyEvidence } from "./writerProjection";

interface DocOrgEvidenceAcc {
  readonly bundles: AccessManifestBundleWireResponse[];
  readonly groupObjectIds: Map<string, string>;
  readonly primaryObjectId: string;
}

function recordDocOrgBundles(
  byOrg: Map<string, DocOrgEvidenceAcc>,
  organizationId: string,
  documentId: string,
  bundles: readonly AccessManifestBundleWireResponse[],
): void {
  let acc = byOrg.get(organizationId);
  if (!acc) {
    acc = {
      bundles: [],
      groupObjectIds: new Map(),
      primaryObjectId: documentId,
    };
    byOrg.set(organizationId, acc);
  }
  acc.bundles.push(...bundles);
  for (const ref of projectionPolicyReferences(bundles, organizationId)) {
    if (
      ref.principalType === "group" &&
      !acc.groupObjectIds.has(ref.principalId)
    ) {
      acc.groupObjectIds.set(ref.principalId, documentId);
    }
  }
}

async function resolveDocumentOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, DocOrgEvidenceAcc>;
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
            objectKind: "document",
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
  const results = input.items.map((item) => {
    if ("failure" in item) return item;
    const orgError = failedOrgErrors.get(item.organizationId);
    return orgError === undefined
      ? item
      : {
          documentId: item.documentId,
          failure: { error: orgError, status: 409 as const },
        };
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
      const byOrg = new Map<string, DocOrgEvidenceAcc>();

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
          recordDocOrgBundles(byOrg, organizationId, documentId, [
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
