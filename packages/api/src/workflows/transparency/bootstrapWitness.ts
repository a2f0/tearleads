import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import { transparencyLogs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { signTransparencyLogFrontier } from "./checkpointSigner";
import type {
  TransparencyLogSigningKeyConfig,
  TransparencyLogWitnessPolicyConfig,
} from "./config";
import type { WitnessFetchFn } from "./witnessClient";
import { witnessTransparencyLogCheckpoint } from "./witnessing";

export interface BootstrapActiveTransparencyWitnessResult {
  readonly logId: string;
  readonly status: "already_witnessed" | "witnessed";
  readonly witnessedTreeSize: number;
}

async function readWitnessedCheckpointState(
  database: ApiDatabase,
  logId: string,
): Promise<BootstrapActiveTransparencyWitnessResult | null> {
  const rows = await database
    .select({
      witnessedCheckpoint: transparencyLogs.witnessedCheckpoint,
      witnessedTreeSize: transparencyLogs.witnessedTreeSize,
    })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId));
  const row = rows[0];
  return row?.witnessedCheckpoint
    ? {
        logId,
        status: "already_witnessed",
        witnessedTreeSize: row.witnessedTreeSize,
      }
    : null;
}

/**
 * Ensures an active transparency log holds a quorum-verified
 * `witnessedCheckpoint` before publishing a Worker serving Gate 3 proof
 * envelopes (avoiding a fresh-deploy outage window before the first 2-minute
 * witnessing cron tick). Signs the initial frontier (including `treeSize = 0`)
 * and submits it to the configured witnesses, failing closed with per-witness
 * diagnostics if quorum fails.
 */
export async function bootstrapActiveTransparencyLogWitness(
  database: ApiDatabase,
  input: {
    readonly fetchFn?: WitnessFetchFn | undefined;
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
    readonly witnessPolicy: TransparencyLogWitnessPolicyConfig;
  },
): Promise<BootstrapActiveTransparencyWitnessResult> {
  const existing = await readWitnessedCheckpointState(database, input.logId);
  if (existing !== null) {
    return existing;
  }
  await signTransparencyLogFrontier(database, {
    logId: input.logId,
    now: input.now,
    signingKey: input.signingKey,
  });
  const outcome = await witnessTransparencyLogCheckpoint(database, {
    fetchFn: input.fetchFn,
    logId: input.logId,
    now: input.now,
    policy: input.witnessPolicy,
  });
  if (outcome.status === "witnessed") {
    return {
      logId: input.logId,
      status: "witnessed",
      witnessedTreeSize: outcome.treeSize,
    };
  }
  if (outcome.status === "superseded" || outcome.status === "quorum_failed") {
    const refreshed = await readWitnessedCheckpointState(database, input.logId);
    if (refreshed !== null) {
      return refreshed;
    }
  }
  if (outcome.status === "quorum_failed") {
    const reasons = outcome.witnessFailures
      .map((failure) => `${failure.witnessId}: ${failure.reason}`)
      .join("; ");
    const suffix = reasons.length > 0 ? `: ${reasons}` : "";
    throw new Error(
      `Failed to witness initial checkpoint for active transparency log '${input.logId}' (status='quorum_failed', ${outcome.verifiedCount}/${outcome.requiredWitnesses})${suffix}`,
    );
  }
  throw new Error(
    `Failed to witness initial checkpoint for active transparency log '${input.logId}' (status='${outcome.status}')`,
  );
}
