import type { QueryDocumentWriterProjectionsRequest } from "@tearleads/validators/request";
import { encodeDocumentWriterProjectionBatch } from "@tearleads/validators/response";
import { runQueryDocumentWriterProjectionsWorkflow } from "../../workflows/documents/queryWriterProjections";
import { heldKekLevelDigests } from "../containers/heldKekLevelDigests";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

const queryBatchProjections = createDatabaseWorkflowService(
  runQueryDocumentWriterProjectionsWorkflow,
);

export async function queryDocumentWriterProjections(
  runtime: Parameters<typeof queryBatchProjections>[0],
  input: QueryDocumentWriterProjectionsRequest & {
    readonly userId: string;
  },
) {
  const { policyEvidenceByOrganization, results } = await queryBatchProjections(
    runtime,
    input,
  );
  const paths = results.flatMap((item) =>
    "failure" in item ? [] : item.projection.authorizingContainerPaths,
  );
  const hints = input.knownCitations;
  return encodeDocumentWriterProjectionBatch({
    heldDirectories: new Set(hints?.directories),
    heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
    known: new Set(hints?.manifests),
    policyEvidenceByOrganization,
    results,
  });
}
