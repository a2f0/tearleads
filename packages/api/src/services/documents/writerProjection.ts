import type {
  KnownTransparencyCheckpoints,
  QueryDocumentWriterProjectionsRequest,
} from "@tearleads/validators/request";
import { encodeDocumentWriterProjectionBatch } from "@tearleads/validators/response";
import { runQueryDocumentWriterProjectionsWorkflow } from "../../workflows/documents/queryWriterProjections";
import { heldKekLevelDigests } from "../containers/heldKekLevelDigests";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import {
  type DocumentContentKeyEpochRef,
  resolveWriterProjectionBatchTransparencyProof,
} from "../transparency/objectProofAttachment";

const queryBatchProjections = createDatabaseWorkflowService(
  runQueryDocumentWriterProjectionsWorkflow,
);

function collectDocumentProjectionProofInputs(
  results: ReturnType<typeof encodeDocumentWriterProjectionBatch>["results"],
): {
  readonly dekRefs: DocumentContentKeyEpochRef[];
  readonly priorityManifestHashes: string[];
} {
  const dekRefs: DocumentContentKeyEpochRef[] = [];
  const priorityManifestHashes: string[] = [];
  for (const item of results) {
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
  const paths = results.flatMap((item) =>
    "failure" in item ? [] : item.projection.authorizingContainerPaths,
  );
  const hints = input.knownCitations;
  const wire = encodeDocumentWriterProjectionBatch({
    heldDirectories: new Set(hints?.directories),
    heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
    known: new Set(hints?.manifests),
    policyEvidenceByOrganization,
    results,
  });

  const { dekRefs, priorityManifestHashes } =
    collectDocumentProjectionProofInputs(wire.results);
  const transparencyProof = await resolveWriterProjectionBatchTransparencyProof(
    runtime,
    {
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
