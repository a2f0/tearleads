import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import {
  readTransparencySigningConfigFromEnv,
  readTransparencyWitnessConfigFromEnv,
} from "../../workflows/transparency/config";
import {
  runTransparencySequenceAndSignSweep,
  type TransparencySequenceSweepSummary,
} from "../../workflows/transparency/sequenceSweep";
import {
  runTransparencyWitnessSweep,
  type TransparencyWitnessSweepSummary,
} from "../../workflows/transparency/witnessing";
import type { ApiServiceRuntime } from "../runtime";

type ReportFailure = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

interface TransparencyMaintenanceOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly logIds?: readonly string[];
  readonly now?: Date;
}

interface MaintenanceSweepBaseInput {
  readonly logIds?: readonly string[] | undefined;
  readonly now?: Date | undefined;
  readonly report: ReportFailure;
}

function bindTransparencyMaintenance<TConfig, TSummary>(
  readConfig: (env?: NodeJS.ProcessEnv) => TConfig,
  runSweep: (
    db: ApiDatabase,
    config: TConfig,
    base: MaintenanceSweepBaseInput,
  ) => Promise<TSummary>,
) {
  return (
    runtime: ApiServiceRuntime,
    report: ReportFailure,
    options: TransparencyMaintenanceOptions = {},
  ): Promise<TSummary> =>
    runSweep(runtime.db, readConfig(options.env), {
      logIds: options.logIds,
      now: options.now,
      report,
    });
}

export const runTransparencySequenceAndSignMaintenance =
  bindTransparencyMaintenance<
    ReturnType<typeof readTransparencySigningConfigFromEnv>,
    TransparencySequenceSweepSummary
  >(readTransparencySigningConfigFromEnv, (db, signingKeysByLogId, base) =>
    runTransparencySequenceAndSignSweep(db, { ...base, signingKeysByLogId }),
  );

export const runTransparencyWitnessMaintenance = bindTransparencyMaintenance<
  ReturnType<typeof readTransparencyWitnessConfigFromEnv>,
  TransparencyWitnessSweepSummary
>(readTransparencyWitnessConfigFromEnv, (db, policiesByLogId, base) =>
  runTransparencyWitnessSweep(db, { ...base, policiesByLogId }),
);
