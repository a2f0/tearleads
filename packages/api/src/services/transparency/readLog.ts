import type {
  TransparencyConsistencyProofResponse,
  TransparencyInclusionProofResponse,
  TransparencyLogCheckpointResponse,
  TransparencyMonitorEntriesResponse,
  TransparencyTileResponse,
} from "@tearleads/validators/response";
import {
  type GetTransparencyConsistencyProofInput,
  type GetTransparencyInclusionProofInput,
  type GetTransparencyTileInput,
  type ListTransparencyEntriesInput,
  runGetTransparencyCheckpointWorkflow,
  runGetTransparencyConsistencyProofWorkflow,
  runGetTransparencyInclusionProofWorkflow,
  runGetTransparencyTileWorkflow,
  runListTransparencyEntriesWorkflow,
  TransparencyLogError,
} from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";

export { TransparencyLogError };

export function getTransparencyCheckpoint(
  runtime: ApiServiceRuntime,
  logId: string,
): Promise<TransparencyLogCheckpointResponse> {
  return runGetTransparencyCheckpointWorkflow(runtime.db, logId);
}

export function getTransparencyTile(
  runtime: ApiServiceRuntime,
  input: GetTransparencyTileInput,
): Promise<TransparencyTileResponse> {
  return runGetTransparencyTileWorkflow(runtime.db, input);
}

export function getTransparencyInclusionProof(
  runtime: ApiServiceRuntime,
  input: GetTransparencyInclusionProofInput,
): Promise<TransparencyInclusionProofResponse> {
  return runGetTransparencyInclusionProofWorkflow(runtime.db, input);
}

export function getTransparencyConsistencyProof(
  runtime: ApiServiceRuntime,
  input: GetTransparencyConsistencyProofInput,
): Promise<TransparencyConsistencyProofResponse> {
  return runGetTransparencyConsistencyProofWorkflow(runtime.db, input);
}

export function listTransparencyEntries(
  runtime: ApiServiceRuntime,
  input: ListTransparencyEntriesInput,
): Promise<TransparencyMonitorEntriesResponse> {
  return runListTransparencyEntriesWorkflow(runtime.db, input);
}
