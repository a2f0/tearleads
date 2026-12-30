import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { ContainerKekLogResponse } from "@tearleads/validators/response";
import { runContainerKekLogWorkflow } from "../../workflows/containers/kekLog";
import type { ApiServiceRuntime } from "../runtime";
import { resolveContainerManifestTransparencyProof } from "../transparency/objectProofAttachment";

export async function getContainerKekLog(
  runtime: ApiServiceRuntime,
  input: {
    readonly afterKeyEpoch: number;
    readonly containerId: string;
    readonly keyringForEpoch: number;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly userId: string;
  },
): Promise<ContainerKekLogResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runContainerKekLogWorkflow(runtime.db, workflowInput);
  const transparencyProof = await resolveContainerManifestTransparencyProof(
    runtime,
    {
      manifestHashes: result.epochs.map((epoch) => epoch.accessManifestHash),
    },
    { knownCheckpoints },
  );
  return transparencyProof === undefined
    ? result
    : { ...result, transparencyProof };
}
