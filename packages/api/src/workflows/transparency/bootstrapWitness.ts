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

const DEFAULT_BOOTSTRAP_WITNESS_MAX_ATTEMPTS = 3;
const DEFAULT_BOOTSTRAP_WITNESS_RETRY_DELAY_MS = 1_000;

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

function parseBootstrapRetryOptions(input: {
  readonly maxAttempts?: number | undefined;
  readonly retryDelayMs?: number | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}) {
  const maxAttempts =
    input.maxAttempts ?? DEFAULT_BOOTSTRAP_WITNESS_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(
      `Invalid bootstrap witness maxAttempts (${String(maxAttempts)}); expected integer >= 1`,
    );
  }
  const retryDelayMs =
    input.retryDelayMs ?? DEFAULT_BOOTSTRAP_WITNESS_RETRY_DELAY_MS;
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error(
      `Invalid bootstrap witness retryDelayMs (${String(retryDelayMs)}); expected finite number >= 0`,
    );
  }
  return {
    maxAttempts,
    retryDelayMs,
    sleep: input.sleep ?? defaultSleep,
  };
}

function formatQuorumFailureError(
  logId: string,
  outcome: {
    readonly requiredWitnesses: number;
    readonly verifiedCount: number;
    readonly witnessFailures: readonly {
      readonly reason: string;
      readonly witnessId: string;
    }[];
  },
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

async function attemptWitnessBootstrap(
  database: ApiDatabase,
  input: {
    readonly fetchFn?: WitnessFetchFn | undefined;
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
    readonly witnessPolicy: TransparencyLogWitnessPolicyConfig;
  },
  attempt: number,
  maxAttempts: number,
): Promise<BootstrapActiveTransparencyWitnessResult | null> {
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
    if (attempt < maxAttempts) {
      return null;
    }
    throw formatQuorumFailureError(input.logId, outcome, attempt, maxAttempts);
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
  input: {
    readonly fetchFn?: WitnessFetchFn | undefined;
    readonly logId: string;
    readonly maxAttempts?: number | undefined;
    readonly now?: Date | undefined;
    readonly retryDelayMs?: number | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
    readonly witnessPolicy: TransparencyLogWitnessPolicyConfig;
  },
): Promise<BootstrapActiveTransparencyWitnessResult> {
  const { maxAttempts, retryDelayMs, sleep } =
    parseBootstrapRetryOptions(input);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const settled = await attemptWitnessBootstrap(
      database,
      input,
      attempt,
      maxAttempts,
    );
    if (settled !== null) {
      return settled;
    }
    const delayMs = retryDelayMs * 2 ** (attempt - 1);
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }
  throw new Error(
    `Failed to witness initial checkpoint for active transparency log '${input.logId}'`,
  );
}
