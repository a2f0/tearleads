import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { DocumentDekLogResponse } from "@tearleads/validators/response";
import { runDocumentDekLogWorkflow } from "../../workflows/documents/dekLog";
import type { ApiServiceRuntime } from "../runtime";
import { resolveContainerManifestTransparencyProof } from "../transparency/objectProofAttachment";

export { DocumentWriterProjectionError } from "../../workflows/documents/writerProjectionError";

export async function getDocumentDekLog(
  runtime: ApiServiceRuntime,
  input: {
    readonly afterKeyEpoch: number;
    readonly documentId: string;
    readonly keyringForEpoch: number;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly userId: string;
  },
): Promise<DocumentDekLogResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const response = await runDocumentDekLogWorkflow(runtime.db, workflowInput);
  const transparencyProof = await resolveContainerManifestTransparencyProof(
    runtime,
    {
      dekRefs: response.epochs.map((epoch) => ({
        contentKeyEpoch: epoch.contentKeyEpoch,
        documentId: response.documentId,
      })),
      manifestHashes: response.epochs.flatMap((epoch) => [
        epoch.signedBundle.linkSetManifestHash,
        epoch.linkSetManifestHash,
      ]),
    },
    { knownCheckpoints },
  );
  return transparencyProof === undefined
    ? response
    : { ...response, transparencyProof };
}
