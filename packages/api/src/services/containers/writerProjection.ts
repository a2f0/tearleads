import type { QueryContainerWriterProjectionsRequest } from "@tearleads/validators/request";
import {
  encodeContainerWriterProjection,
  encodeContainerWriterProjectionBatch,
} from "@tearleads/validators/response";
import { parseKnownManifestHints } from "@tearleads/validators/util";
import { runQueryContainerWriterProjectionsWorkflow } from "../../workflows/containers/queryWriterProjections";
import { runContainerWriterProjectionWorkflow } from "../../workflows/containers/writerProjection";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import { heldKekLevelDigests } from "./heldKekLevelDigests";

export {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
} from "../../workflows/containers/writerProjection";

const getFullProjection = createDatabaseWorkflowService(
  runContainerWriterProjectionWorkflow,
);
const queryBatchProjections = createDatabaseWorkflowService(
  runQueryContainerWriterProjectionsWorkflow,
);

export async function getContainerWriterProjection(
  runtime: Parameters<typeof getFullProjection>[0],
  input: Parameters<typeof getFullProjection>[1] & {
    readonly knownManifests?: string | undefined;
  },
) {
  const projection = await getFullProjection(runtime, input);
  // Built, authorized and verified as for any reader; each distinct bundle
  // travels once, and the bundles, KEK levels and directory payloads the
  // request holds are cited but not sent.
  const hints = parseKnownManifestHints(input.knownManifests ?? "");
  return encodeContainerWriterProjection(
    projection,
    new Set(hints?.manifests),
    await heldKekLevelDigests([projection], hints?.kekLevels ?? []),
    new Set(hints?.directories),
  );
}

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
