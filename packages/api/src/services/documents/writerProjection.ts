import type { QueryDocumentWriterProjectionsRequest } from "@tearleads/validators/request";
import {
  encodeDocumentWriterProjection,
  encodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import { parseKnownManifestHints } from "@tearleads/validators/util";
import { runQueryDocumentWriterProjectionsWorkflow } from "../../workflows/documents/queryWriterProjections";
import {
  DocumentWriterProjectionError,
  runDocumentWriterProjectionWorkflow,
} from "../../workflows/documents/writerProjection";
import { heldKekLevelDigests } from "../containers/heldKekLevelDigests";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

export { DocumentWriterProjectionError };

const getFullProjection = createDatabaseWorkflowService(
  runDocumentWriterProjectionWorkflow,
);
const queryBatchProjections = createDatabaseWorkflowService(
  runQueryDocumentWriterProjectionsWorkflow,
);

export async function getDocumentWriterProjection(
  runtime: Parameters<typeof getFullProjection>[0],
  input: Parameters<typeof getFullProjection>[1] & {
    readonly knownManifests?: string | undefined;
  },
) {
  const projection = await getFullProjection(runtime, input);
  // See getContainerWriterProjection.
  const hints = parseKnownManifestHints(input.knownManifests ?? "");
  return encodeDocumentWriterProjection(
    projection,
    new Set(hints?.manifests),
    await heldKekLevelDigests(
      projection.authorizingContainerPaths,
      hints?.kekLevels ?? [],
    ),
    new Set(hints?.directories),
  );
}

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
