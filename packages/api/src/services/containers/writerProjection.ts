import type {
  KnownTransparencyCheckpoints,
  QueryContainerWriterProjectionsRequest,
} from "@tearleads/validators/request";
import { encodeContainerWriterProjectionBatch } from "@tearleads/validators/response";
import { runQueryContainerWriterProjectionsWorkflow } from "../../workflows/containers/queryWriterProjections";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import {
  type DocumentContentKeyEpochRef,
  resolveWriterProjectionBatchTransparencyProof,
} from "../transparency/objectProofAttachment";
import { heldKekLevelDigests } from "./heldKekLevelDigests";

export {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
} from "../../workflows/containers/writerProjection";

const queryBatchProjections = createDatabaseWorkflowService(
  runQueryContainerWriterProjectionsWorkflow,
);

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
  const paths = results.flatMap((item) =>
    "failure" in item ? [] : [item.projection],
  );
  const hints = input.knownCitations;
  const wire = encodeContainerWriterProjectionBatch({
    heldDirectories: new Set(hints?.directories),
    heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
    known: new Set(hints?.manifests),
    policyEvidenceByOrganization,
    results,
  });

  const containerDeletions: {
    readonly containerId: string;
    readonly organizationId: string;
    readonly prevHash: string;
  }[] = [];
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
    if (headHash) {
      priorityManifestHashes.push(headHash);
    }
    if (item.metadataDocument) {
      priorityManifestHashes.push(item.metadataDocument.documentManifest);
      dekRefs.push({
        contentKeyEpoch: item.metadataDocument.contentKeyBundle.contentKeyEpoch,
        documentId: item.metadataDocument.documentId,
      });
    }
  }
  const transparencyProof = await resolveWriterProjectionBatchTransparencyProof(
    runtime,
    {
      containerDeletions,
      dekRefs,
      manifestHashes: [...Object.keys(wire.bundles), ...wire.omittedBundles],
      policyEvidenceByOrganization: wire.policyEvidenceByOrganization,
      priorityManifestHashes,
    },
    { knownCheckpoints },
  );
  return {
    ...wire,
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
