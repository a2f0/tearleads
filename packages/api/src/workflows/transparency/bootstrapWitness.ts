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

const BOOTSTRAP_WITNESS_MAX_ATTEMPTS = 3;
const BOOTSTRAP_WITNESS_RETRY_DELAY_MS = 1_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

interface QuorumFailureDetails {
  readonly requiredWitnesses: number;
  readonly verifiedCount: number;
  readonly witnessFailures: readonly {
    readonly reason: string;
    readonly witnessId: string;
  }[];
}

function formatQuorumFailureError(
  logId: string,
  outcome: QuorumFailureDetails,
  attempt: number,
  maxAttempts: number,
): Error {
  const reasons = outcome.witnessFailures
    .map((failure) => `${failure.witnessId}: ${failure.reason}`)
    .join("; ");
  const suffix = reasons.length > 0 ? `: ${reasons}` : "";
  return new Error(
    `Failed to witness initial checkpoint for active transparency log '${logId}' (status='quorum_failed', ${outcome.verifiedCount}/${outcome.requiredWitnesses}, attempts=${attempt}/${maxAttempts})${suffix}`,
  );
}

type BootstrapAttemptOutcome =
  | {
      readonly kind: "done";
      readonly result: BootstrapActiveTransparencyWitnessResult;
    }
  | { readonly kind: "quorum_failed"; readonly details: QuorumFailureDetails };

export interface BootstrapActiveTransparencyWitnessInput {
  readonly fetchFn?: WitnessFetchFn | undefined;
  readonly logId: string;
  readonly now?: Date | undefined;
  readonly signingKey: TransparencyLogSigningKeyConfig;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly witnessPolicy: TransparencyLogWitnessPolicyConfig;
}

async function attemptWitnessBootstrap(
  database: ApiDatabase,
  input: BootstrapActiveTransparencyWitnessInput,
): Promise<BootstrapAttemptOutcome> {
  const existing = await readWitnessedCheckpointState(database, input.logId);
  if (existing !== null) {
    return { kind: "done", result: existing };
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
      kind: "done",
      result: {
        logId: input.logId,
        status: "witnessed",
        witnessedTreeSize: outcome.treeSize,
      },
    };
  }
  if (outcome.status === "superseded" || outcome.status === "quorum_failed") {
    const refreshed = await readWitnessedCheckpointState(database, input.logId);
    if (refreshed !== null) {
      return { kind: "done", result: refreshed };
    }
  }
  if (outcome.status === "quorum_failed") {
    return { kind: "quorum_failed", details: outcome };
  }
  throw new Error(
    `Failed to witness initial checkpoint for active transparency log '${input.logId}' (status='${outcome.status}')`,
  );
}

/**
 * Ensures an active transparency log holds a quorum-verified
 * `witnessedCheckpoint` before publishing a Worker serving Gate 3 proof
 * envelopes (avoiding a fresh-deploy outage window before the first 2-minute
 * witnessing cron tick). Signs the initial frontier (including `treeSize = 0`)
 * and submits it to the configured witnesses with bounded exponential backoff
 * on transient quorum failures, failing closed with per-witness diagnostics if
 * quorum still fails.
 */
export async function bootstrapActiveTransparencyLogWitness(
  database: ApiDatabase,
  input: BootstrapActiveTransparencyWitnessInput,
): Promise<BootstrapActiveTransparencyWitnessResult> {
  const sleep = input.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    const step = await attemptWitnessBootstrap(database, input);
    if (step.kind === "done") {
      return step.result;
    }
    if (attempt >= BOOTSTRAP_WITNESS_MAX_ATTEMPTS) {
      throw formatQuorumFailureError(
        input.logId,
        step.details,
        attempt,
        BOOTSTRAP_WITNESS_MAX_ATTEMPTS,
      );
    }
    await sleep(BOOTSTRAP_WITNESS_RETRY_DELAY_MS * 2 ** (attempt - 1));
  }
}
