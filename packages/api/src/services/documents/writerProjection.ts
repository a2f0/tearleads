import type {
  KnownTransparencyCheckpoints,
  QueryDocumentWriterProjectionsRequest,
} from "@tearleads/validators/request";
import {
  type DocumentWriterProjectionBatchItemInput,
  encodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import { runQueryDocumentWriterProjectionsWorkflow } from "../../workflows/documents/queryWriterProjections";
import { heldKekLevelDigests } from "../containers/heldKekLevelDigests";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import {
  type BatchItemLeafDependencies,
  resolveBatchProjectionWithIsolation,
} from "../transparency/batchProjectionProof";
import type { DocumentContentKeyEpochRef } from "../transparency/objectProofAttachment";

const queryBatchProjections = createDatabaseWorkflowService(
  runQueryDocumentWriterProjectionsWorkflow,
);

function describeDocumentBatchItem(
  item: DocumentWriterProjectionBatchItemInput,
): BatchItemLeafDependencies | null {
  if ("failure" in item) return null;
  const doc = item.projection;
  return {
    dekRefs: [
      {
        contentKeyEpoch: doc.contentKeyBundle.contentKeyEpoch,
        documentId: doc.documentId,
      },
    ],
    manifestBundles: [
      doc.documentManifest,
      ...doc.documentManifestHistory,
      ...doc.documentContainerManifestHistory,
      ...doc.documentManifestContainerPaths.flat(),
      ...doc.authorizingContainerPaths.flatMap((p) => [
        ...p.path,
        ...p.containerKeks.flatMap((kek) => kek.containerManifestHistory),
      ]),
      ...(doc.linkedContainerPublicPaths?.flatMap((entry) => entry.path) ?? []),
    ],
    organizationId: item.organizationId,
  };
}

function extractDocumentWireProofInputs(
  wire: ReturnType<typeof encodeDocumentWriterProjectionBatch>,
) {
  const dekRefs: DocumentContentKeyEpochRef[] = [];
  const priorityManifestHashes: string[] = [];
  for (const item of wire.results) {
    if ("failure" in item) continue;
    priorityManifestHashes.push(item.projection.documentManifest);
    for (const entry of [
      ...item.projection.authorizingContainerPaths,
      ...(item.projection.linkedContainerPublicPaths ?? []),
    ]) {
      const head = entry.path.at(-1);
      if (head) priorityManifestHashes.push(head);
    }
    dekRefs.push({
      contentKeyEpoch: item.projection.contentKeyBundle.contentKeyEpoch,
      documentId: item.projection.documentId,
    });
  }
  return { dekRefs, priorityManifestHashes };
}

export async function queryDocumentWriterProjections(
  runtime: Parameters<typeof queryBatchProjections>[0],
  input: QueryDocumentWriterProjectionsRequest & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly userId: string;
  },
) {
  const { knownCheckpoints, ...workflowInput } = input;
  const { policyEvidenceByOrganization, results } = await queryBatchProjections(
    runtime,
    workflowInput,
  );
  const hints = input.knownCitations;
  return resolveBatchProjectionWithIsolation({
    describeItem: describeDocumentBatchItem,
    encode: async (state) => {
      const paths = state.results.flatMap((item) =>
        "failure" in item ? [] : item.projection.authorizingContainerPaths,
      );
      return encodeDocumentWriterProjectionBatch({
        heldDirectories: new Set(hints?.directories),
        heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
        known: new Set(hints?.manifests),
        policyEvidenceByOrganization: state.policyEvidenceByOrganization,
        results: state.results,
      });
    },
    extractProofInputs: extractDocumentWireProofInputs,
    knownCheckpoints,
    policyEvidenceByOrganization,
    results,
    runtime,
    toItemFailure: (item) => ({
      documentId: item.documentId,
      failure: {
        error: "Required transparency proof is unavailable for this item",
        status: 409 as const,
      },
    }),
  });
}
