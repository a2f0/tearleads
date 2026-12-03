import type { QueryContainerWriterProjectionsRequest } from "@tearleads/validators/request";
import { encodeContainerWriterProjectionBatch } from "@tearleads/validators/response";
import { runQueryContainerWriterProjectionsWorkflow } from "../../workflows/containers/queryWriterProjections";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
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
    readonly userId: string;
  },
) {
  const { policyEvidenceByOrganization, results } = await queryBatchProjections(
    runtime,
    input,
  );
  const paths = results.flatMap((item) =>
    "failure" in item ? [] : [item.projection],
  );
  const hints = input.knownCitations;
  return encodeContainerWriterProjectionBatch({
    heldDirectories: new Set(hints?.directories),
    heldLevel: await heldKekLevelDigests(paths, hints?.kekLevels ?? []),
    known: new Set(hints?.manifests),
    policyEvidenceByOrganization,
    results,
  });
}
