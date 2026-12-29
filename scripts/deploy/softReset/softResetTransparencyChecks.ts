import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runReadOnlyPostgresJsonQuery } from "./softResetChecks";
import type { ProviderRecord } from "./softResetPlans";
import type { ResetRun } from "./softResetRuntime";

export function validateSoftResetTransparencyLogIds(
  existingLogIds: unknown,
  configuredLogId: string,
  tier: string,
): readonly string[] {
  if (
    !Array.isArray(existingLogIds) ||
    !existingLogIds.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("Invalid database verification result.");
  }
  if (existingLogIds.includes(configuredLogId)) {
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID (${configuredLogId}) already exists in the ${tier} database; configure a fresh logId in .secrets/${tier}/worker.env before soft-resetting so witnesses and clients never observe a split history.`,
    );
  }
  return existingLogIds;
}

export async function assertTransparencyLogIdNotReused(
  run: ResetRun,
  connection: ProviderRecord,
  configuredLogId: string,
): Promise<void> {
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
  const existing = hasTable
    ? await runReadOnlyPostgresJsonQuery(
        run,
        connection,
        "SELECT coalesce(json_agg(log_id ORDER BY log_id), '[]'::json) FROM public.transparency_logs",
      )
    : [];
  const existingLogIds = validateSoftResetTransparencyLogIds(
    existing,
    configuredLogId,
    run.tier,
  );
  writeFileSync(
    join(run.dir, "transparency-logs-before.json"),
    JSON.stringify({ configuredLogId, existingLogIds }, null, 2),
    { mode: 0o600 },
  );
}
