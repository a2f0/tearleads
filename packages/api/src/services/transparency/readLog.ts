import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  runGetTransparencyCheckpointWorkflow,
  runGetTransparencyConsistencyProofWorkflow,
  runGetTransparencyInclusionProofWorkflow,
  runGetTransparencyTileWorkflow,
  runListTransparencyEntriesWorkflow,
  TransparencyLogError,
} from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";

export { TransparencyLogError };

function bindReadLogWorkflow<TInput, TResult>(
  workflow: (db: ApiDatabase, input: TInput) => Promise<TResult>,
) {
  return (runtime: ApiServiceRuntime, input: TInput): Promise<TResult> =>
    workflow(runtime.db, input);
}

export const getTransparencyCheckpoint = bindReadLogWorkflow(
  runGetTransparencyCheckpointWorkflow,
);
export const getTransparencyTile = bindReadLogWorkflow(
  runGetTransparencyTileWorkflow,
);
export const getTransparencyInclusionProof = bindReadLogWorkflow(
  runGetTransparencyInclusionProofWorkflow,
);
export const getTransparencyConsistencyProof = bindReadLogWorkflow(
  runGetTransparencyConsistencyProofWorkflow,
);
export const listTransparencyEntries = bindReadLogWorkflow(
  runListTransparencyEntriesWorkflow,
);
