import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import {
  runTransparencySequenceAndSignSweep,
  type TransparencySequenceSweepSummary,
} from "../../workflows/transparency/checkpointSigner";
import {
  readTransparencySigningConfigFromEnv,
  readTransparencyWitnessConfigFromEnv,
} from "../../workflows/transparency/config";
import {
  runTransparencyWitnessSweep,
  type TransparencyWitnessSweepSummary,
} from "../../workflows/transparency/witnessing";
import type { ApiServiceRuntime } from "../runtime";

type ReportFailure = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

export function runTransparencySequenceAndSignMaintenance(
  runtime: ApiServiceRuntime,
  report: ReportFailure,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly logIds?: readonly string[];
    readonly now?: Date;
  } = {},
): Promise<TransparencySequenceSweepSummary> {
  const signingKeysByLogId = readTransparencySigningConfigFromEnv(options.env);
  return runTransparencySequenceAndSignSweep(runtime.db, {
    logIds: options.logIds,
    now: options.now,
    report,
    signingKeysByLogId,
  });
}

export function runTransparencyWitnessMaintenance(
  runtime: ApiServiceRuntime,
  report: ReportFailure,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly logIds?: readonly string[];
    readonly now?: Date;
  } = {},
): Promise<TransparencyWitnessSweepSummary> {
  const policiesByLogId = readTransparencyWitnessConfigFromEnv(options.env);
  return runTransparencyWitnessSweep(runtime.db, {
    logIds: options.logIds,
    now: options.now,
    policiesByLogId,
    report,
  });
}
