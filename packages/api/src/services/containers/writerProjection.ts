import type {
  KnownTransparencyCheckpoints,
  QueryContainerWriterProjectionsRequest,
} from "@tearleads/validators/request";
import {
  type ContainerWriterProjectionBatchItemInput,
  encodeContainerWriterProjectionBatch,
} from "@tearleads/validators/response";
import { runQueryContainerWriterProjectionsWorkflow } from "../../workflows/containers/queryWriterProjections";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import {
  type BatchItemLeafDependencies,
  type ContainerDeletionProofRef,
  resolveBatchProjectionWithIsolation,
} from "../transparency/batchProjectionProof";
import type { DocumentContentKeyEpochRef } from "../transparency/objectProofAttachment";
import { heldKekLevelDigests } from "./heldKekLevelDigests";

export {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
} from "../../workflows/containers/writerProjection";

const queryBatchProjections = createDatabaseWorkflowService(
  runQueryContainerWriterProjectionsWorkflow,
);

const TRANSPARENCY_PROOF_UNAVAILABLE_MESSAGE =
  "Required transparency proof is unavailable for this item";

function describeContainerBatchItem(
  item: ContainerWriterProjectionBatchItemInput,
): BatchItemLeafDependencies | null {
  if ("failure" in item) {
    const prevHash = item.deletion?.path.at(-1)?.manifestHash;
    if (!item.deletion || !prevHash) return null;
    return {
      containerDeletion: {
        containerId: item.containerId,
        organizationId: item.deletion.organizationId,
        prevHash,
      },
      dekRefs: [],
      manifestBundles: [
        ...item.deletion.path,
        ...item.deletion.containerManifestHistory,
      ],
      organizationId: item.deletion.organizationId,
    };
  }
  const meta = item.metadataDocument;
  return {
    dekRefs: [],
    manifestBundles: [
      ...item.projection.path,
      ...item.projection.containerKeks.flatMap(
        (kek) => kek.containerManifestHistory,
      ),
    ],
    ...(meta
      ? {
          metadataDekRef: {
            contentKeyEpoch: meta.contentKeyBundle.contentKeyEpoch,
            documentId: meta.documentId,
          },
          metadataManifestBundles: [
            meta.documentManifest,
            ...meta.documentManifestHistory,
            ...meta.documentContainerManifestHistory,
            ...meta.documentManifestContainerPaths.flat(),
          ],
        }
      : {}),
    organizationId: item.projection.organizationId,
  };
}

function extractContainerWireProofInputs(
  wire: ReturnType<typeof encodeContainerWriterProjectionBatch>,
) {
  const containerDeletions: ContainerDeletionProofRef[] = [];
  const dekRefs: DocumentContentKeyEpochRef[] = [];
  const priorityManifestHashes: string[] = [];
  for (const item of wire.results) {
    if ("failure" in item) {
      const prevHash = item.deletion?.path.at(-1);
      if (item.deletion && prevHash) {
        containerDeletions.push({
          containerId: item.containerId,
          organizationId: item.deletion.organizationId,
          prevHash,
        });
        priorityManifestHashes.push(prevHash);
      }
      continue;
    }
    const headHash = item.projection.path.at(-1);
    if (headHash) priorityManifestHashes.push(headHash);
    if (item.metadataDocument) {
      priorityManifestHashes.push(item.metadataDocument.documentManifest);
      dekRefs.push({
        contentKeyEpoch: item.metadataDocument.contentKeyBundle.contentKeyEpoch,
        documentId: item.metadataDocument.documentId,
      });
    }
  }
  return { containerDeletions, dekRefs, priorityManifestHashes };
}

export async function queryContainerWriterProjections(
  runtime: Parameters<typeof queryBatchProjections>[0],
  input: QueryContainerWriterProjectionsRequest & {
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
    describeItem: describeContainerBatchItem,
    encode: async (state) => {
      const paths = state.results.flatMap((item) =>
        "failure" in item ? [] : [item.projection],
      );
      return encodeContainerWriterProjectionBatch({
        heldDirectories: new Set(hints?.directories),
        heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
        known: new Set(hints?.manifests),
        policyEvidenceByOrganization: state.policyEvidenceByOrganization,
        results: state.results,
      });
    },
    extractProofInputs: extractContainerWireProofInputs,
    knownCheckpoints,
    policyEvidenceByOrganization,
    results,
    runtime,
    toItemFailure: (item) =>
      "failure" in item
        ? {
            containerId: item.containerId,
            failure: item.failure,
          }
        : {
            containerId: item.containerId,
            failure: {
              error: TRANSPARENCY_PROOF_UNAVAILABLE_MESSAGE,
              status: 409 as const,
            },
          },
    toMetadataFailure: (item) =>
      "failure" in item
        ? item
        : {
            containerId: item.containerId,
            metadataDocumentFailure: {
              error: TRANSPARENCY_PROOF_UNAVAILABLE_MESSAGE,
              status: 409 as const,
            },
            projection: item.projection,
          },
  });
}
