import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runReadOnlyPostgresJsonQuery } from "./softResetChecks";
import type { Identity, ProviderRecord } from "./softResetPlans";
import type { ResetRun } from "./softResetRuntime";

// Witnesses and clients remember a log's history, so a rebuilt database must
// never restart one the live database already holds.
export type TransparencyLogPlan =
  | { readonly status: "keep" }
  | {
      readonly status: "rotate";
      readonly configuredLogId: string;
      readonly existingLogIds: readonly string[];
    };

export function planTransparencyLog(
  existingLogIds: unknown,
  identity: Pick<Identity, "hasWitnessEnv"> & {
    readonly transparencyActiveLogId: string;
  },
  tier: string,
): TransparencyLogPlan {
  if (
    !Array.isArray(existingLogIds) ||
    !existingLogIds.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("Invalid database verification result.");
  }
  const configuredLogId = identity.transparencyActiveLogId;
  if (!existingLogIds.includes(configuredLogId)) return { status: "keep" };
  if (!identity.hasWitnessEnv) {
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID (${configuredLogId}) already exists in the ${tier} database, and without .secrets/${tier}/witness.env the reset cannot rotate it: external witnesses must accept a fresh logId first (docs/keying-design/witnessing.md).`,
    );
  }
  return { status: "rotate", configuredLogId, existingLogIds };
}

export async function readTransparencyLogPlan(
  run: ResetRun,
  connection: ProviderRecord,
  identity: Identity,
): Promise<TransparencyLogPlan> {
  const { hasWitnessEnv, transparencyActiveLogId } = identity;
  if (transparencyActiveLogId === undefined) return { status: "keep" };
  // Query to_regclass first: Postgres resolves FROM public.transparency_logs
  // during query analysis before evaluating a CASE branch, so a single query
  // would fail on tiers that have not yet run 0034_transparency_log.sql.
  const hasTable = await runReadOnlyPostgresJsonQuery(
    run,
    connection,
    "SELECT to_json(to_regclass('public.transparency_logs') IS NOT NULL)",
  );
  if (typeof hasTable !== "boolean") {
    throw new Error("Invalid database verification result.");
  }
  const existingLogIds = hasTable
    ? await runReadOnlyPostgresJsonQuery(
        run,
        connection,
        "SELECT coalesce(json_agg(log_id ORDER BY log_id), '[]'::json) FROM public.transparency_logs",
      )
    : [];
  const plan = planTransparencyLog(
    existingLogIds,
    {
      transparencyActiveLogId,
      ...(hasWitnessEnv === undefined ? {} : { hasWitnessEnv }),
    },
    run.tier,
  );
  writeFileSync(
    join(run.dir, "transparency-logs-before.json"),
    JSON.stringify(
      { configuredLogId: transparencyActiveLogId, existingLogIds },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  return plan;
}

// The last step before maintenance: the live tier still serves the old log, so
// its secrets change only once nothing else can refuse the reset. The originals
// stay in the private run record, which only a completed reset removes.
export async function rotateTransparencyLog(
  run: ResetRun,
  plan: TransparencyLogPlan & { readonly status: "rotate" },
  readIdentity: () => Promise<Identity>,
): Promise<void> {
  console.log(
    `Rotating .secrets/${run.tier} to a fresh transparency log; originals are kept in ${run.privateDir} until the reset completes.`,
  );
  await run.exec(
    [
      "scripts/admin/rotateTransparencyLog.sh",
      run.tier,
      "--backup-dir",
      run.privateDir,
    ],
    "bounded-command",
  );
  const { transparencyActiveLogId: rotated } = await readIdentity();
  if (rotated === undefined || plan.existingLogIds.includes(rotated)) {
    throw new Error(
      `Rotating the ${run.tier} transparency log did not configure a fresh logId.`,
    );
  }
  writeFileSync(
    join(run.dir, "transparency-log-rotation.json"),
    JSON.stringify({ from: plan.configuredLogId, to: rotated }, null, 2),
    { mode: 0o600 },
  );
  console.log(
    `Rotated the ${run.tier} transparency log: ${plan.configuredLogId} -> ${rotated}. Rebuild native clients that trust the old log.`,
  );
}
