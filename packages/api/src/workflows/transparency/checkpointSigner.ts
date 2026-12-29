import { createHash } from "node:crypto";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import {
  type SignedTransparencyCheckpointResult,
  type SignTransparencyCheckpointInput,
  signTransparencyCheckpoint,
  verifyTransparencyCheckpoint,
} from "@tearleads/crypto/transparency";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { C2SP_ED25519_SIG_TYPE, parseC2spVkey } from "./c2spNote";
import type { TransparencyLogSigningKeyConfig } from "./config";
import {
  type QuarantinedPendingLeafEvent,
  sequenceTransparencyLogBatch,
} from "./sequencer";

const DEFAULT_MAX_DRAIN_BATCHES = 16;

export type SignCheckpointFn = (
  input: SignTransparencyCheckpointInput,
) => Promise<SignedTransparencyCheckpointResult>;

export type SignFrontierResult =
  | {
      readonly logId: string;
      readonly status: "not_found";
    }
  | {
      readonly logId: string;
      readonly signedTreeSize: number;
      readonly status: "signed" | "skipped_inactive" | "up_to_date";
    };

export interface SequenceAndSignLogResult {
  readonly batchesRun: number;
  readonly hasMorePending: boolean;
  readonly logId: string;
  readonly quarantinedEvents: readonly QuarantinedPendingLeafEvent[];
  readonly sequencedCount: number;
  readonly sequencedTreeSize: number;
  readonly signResult: SignFrontierResult;
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveSigningMaterial(
  log: typeof transparencyLogs.$inferSelect,
  signingKey: TransparencyLogSigningKeyConfig,
): {
  readonly c2spEd25519Seed?: Uint8Array | undefined;
  readonly expectedC2spPublicKey?: Uint8Array | undefined;
} {
  if (signingKey.logId !== log.logId) {
    throw new Error(
      `Signing key logId '${signingKey.logId}' does not match log '${log.logId}'`,
    );
  }
  if (sha256HexBytes(signingKey.mlDsa87PublicKey) !== log.logKeyFingerprint) {
    throw new Error(
      `Configured ML-DSA-87 public key fingerprint does not match transparency log '${log.logId}'`,
    );
  }
  if (log.c2spLogVkey === null) {
    return {};
  }
  const parsedVkey = parseC2spVkey(log.c2spLogVkey);
  if (
    parsedVkey.sigType !== C2SP_ED25519_SIG_TYPE ||
    parsedVkey.keyName !== log.logId
  ) {
    throw new Error(
      `Stored c2spLogVkey on transparency log '${log.logId}' is invalid`,
    );
  }
  if (signingKey.c2spEd25519Seed === undefined) {
    throw new Error(
      `Transparency log '${log.logId}' declares c2spLogVkey but c2spEd25519Seed is missing`,
    );
  }
  return {
    c2spEd25519Seed: signingKey.c2spEd25519Seed,
    expectedC2spPublicKey: parsedVkey.publicKey,
  };
}

async function persistMonotonicSignedCheckpoint(input: {
  readonly checkpoint: TransparencyStoredCheckpoint;
  readonly db: ApiDatabase;
  readonly fallbackSignedTreeSize: number;
  readonly logId: string;
  readonly now: Date;
  readonly targetTreeSize: number;
}): Promise<SignFrontierResult> {
  const updated = await input.db
    .update(transparencyLogs)
    .set({
      signedCheckpoint: input.checkpoint,
      signedTreeSize: input.targetTreeSize,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(transparencyLogs.logId, input.logId),
        inArray(transparencyLogs.status, ["active", "frozen"]),
        or(
          lt(transparencyLogs.signedTreeSize, input.targetTreeSize),
          and(
            eq(transparencyLogs.signedTreeSize, 0),
            isNull(transparencyLogs.signedCheckpoint),
          ),
        ),
      ),
    )
    .returning({ signedTreeSize: transparencyLogs.signedTreeSize });

  const persistedSize = updated[0]?.signedTreeSize;
  if (persistedSize !== undefined) {
    return {
      logId: input.logId,
      signedTreeSize: persistedSize,
      status: "signed",
    };
  }
  const [current] = await input.db
    .select({ signedTreeSize: transparencyLogs.signedTreeSize })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);
  return {
    logId: input.logId,
    signedTreeSize: current?.signedTreeSize ?? input.fallbackSignedTreeSize,
    status: "up_to_date",
  };
}

/**
 * Signs the current committed `(sequencedTreeSize, sequencedLogRoot)` frontier
 * OUTSIDE any database row lock and persists `(signedTreeSize, signedCheckpoint)`
 * monotonically via a conditional `UPDATE` so concurrent signers can never
 * regress `signedTreeSize` and crashes between sequencing and signing recover
 * automatically.
 */
export async function signTransparencyLogFrontier(
  db: ApiDatabase,
  input: {
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly signCheckpoint?: SignCheckpointFn | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
  },
): Promise<SignFrontierResult> {
  const now = input.now ?? new Date();
  const signFn = input.signCheckpoint ?? signTransparencyCheckpoint;

  const [log] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);

  if (!log) {
    return {
      logId: input.logId,
      status: "not_found",
    };
  }
  if (log.status !== "active" && log.status !== "frozen") {
    return {
      logId: log.logId,
      signedTreeSize: log.signedTreeSize,
      status: "skipped_inactive",
    };
  }
  const needsInitialZeroSign =
    log.signedTreeSize === 0 && log.signedCheckpoint === null;
  if (log.sequencedTreeSize <= log.signedTreeSize && !needsInitialZeroSign) {
    return {
      logId: log.logId,
      signedTreeSize: log.signedTreeSize,
      status: "up_to_date",
    };
  }

  const { c2spEd25519Seed, expectedC2spPublicKey } = resolveSigningMaterial(
    log,
    input.signingKey,
  );
  const targetTreeSize = log.sequencedTreeSize;
  const signed = await signFn({
    ...(c2spEd25519Seed === undefined ? {} : { c2spEd25519Seed }),
    issuedAt: now.toISOString(),
    logId: log.logId,
    logMlDsa87PublicKey: input.signingKey.mlDsa87PublicKey,
    logMlDsa87SecretKey: input.signingKey.mlDsa87SecretKey,
    logRoot: log.sequencedLogRoot,
    treeSize: targetTreeSize,
  });

  const verified = await verifyTransparencyCheckpoint({
    ...(expectedC2spPublicKey === undefined
      ? {}
      : { c2spEd25519PublicKey: expectedC2spPublicKey }),
    checkpointJson: signed.checkpointJson,
    logMlDsa87PublicKey: input.signingKey.mlDsa87PublicKey,
  });
  if (!verified.ok) {
    throw new Error(
      `Signed checkpoint failed self-verification for '${log.logId}': ${verified.error.code}`,
    );
  }

  const parsedCheckpoint: TransparencyStoredCheckpoint =
    TransparencyCheckpointResponseSchema.parse(
      JSON.parse(signed.checkpointJson),
    );
  return persistMonotonicSignedCheckpoint({
    checkpoint: parsedCheckpoint,
    db,
    fallbackSignedTreeSize: log.signedTreeSize,
    logId: log.logId,
    now,
    targetTreeSize,
  });
}

async function recoverSignOnDrainFailure(input: {
  readonly db: ApiDatabase;
  readonly logId: string;
  readonly now?: Date | undefined;
  readonly signCheckpoint?: SignCheckpointFn | undefined;
  readonly signingKey: TransparencyLogSigningKeyConfig;
}): Promise<boolean> {
  try {
    const result = await signTransparencyLogFrontier(input.db, {
      logId: input.logId,
      now: input.now,
      signCheckpoint: input.signCheckpoint,
      signingKey: input.signingKey,
    });
    return result.status === "signed";
  } catch (signError) {
    console.error(
      `[transparency.sequence] recovery signing failed for '${input.logId}':`,
      signError,
    );
    return false;
  }
}

async function drainPendingTransparencyBatches(
  db: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly maxBatches: number;
    readonly now?: Date | undefined;
    readonly onQuarantinedLeaf?:
      | ((event: QuarantinedPendingLeafEvent) => void)
      | undefined;
    readonly totals?:
      | { quarantinedLeaves: number; sequencedLeaves: number }
      | undefined;
  },
) {
  let batchesRun = 0;
  let hasMorePending = false;
  let sequencedCount = 0;
  let sequencedTreeSize = 0;
  const quarantinedEvents: QuarantinedPendingLeafEvent[] = [];

  for (let batch = 0; batch < input.maxBatches; batch += 1) {
    const batchResult = await sequenceTransparencyLogBatch(db, {
      batchSize: input.batchSize,
      logId: input.logId,
      now: input.now,
      onQuarantinedLeaf: input.onQuarantinedLeaf,
    });
    batchesRun += 1;
    if (batchResult.status === "not_found") break;
    sequencedCount += batchResult.sequencedCount;
    sequencedTreeSize = batchResult.sequencedTreeSize;
    quarantinedEvents.push(...batchResult.quarantinedEvents);
    if (input.totals) {
      input.totals.sequencedLeaves = sequencedCount;
      input.totals.quarantinedLeaves = quarantinedEvents.length;
    }
    hasMorePending = batchResult.hasMore;
    if (batchResult.status !== "sequenced" || !batchResult.hasMore) break;
  }

  return {
    batchesRun,
    hasMorePending,
    quarantinedEvents,
    sequencedCount,
    sequencedTreeSize,
  };
}

/**
 * Drains pending leaves for one transparency log (bounded by `maxBatches`) and
 * signs its committed frontier outside any DB lock (including crash recovery
 * when `sequencedTreeSize > signedTreeSize` with zero pending rows). If batch
 * draining fails mid-way, still attempts to sign any already-committed frontier
 * before rethrowing.
 */
export async function sequenceAndSignTransparencyLog(
  db: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly maxBatches?: number | undefined;
    readonly now?: Date | undefined;
    readonly onQuarantinedLeaf?:
      | ((event: QuarantinedPendingLeafEvent) => void)
      | undefined;
    readonly signCheckpoint?: SignCheckpointFn | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
    readonly totals?:
      | {
          quarantinedLeaves: number;
          sequencedLeaves: number;
          signedLogs?: number;
        }
      | undefined;
  },
): Promise<SequenceAndSignLogResult> {
  const maxBatches = Math.max(1, input.maxBatches ?? DEFAULT_MAX_DRAIN_BATCHES);
  let drained: Awaited<ReturnType<typeof drainPendingTransparencyBatches>>;
  try {
    drained = await drainPendingTransparencyBatches(db, {
      batchSize: input.batchSize,
      logId: input.logId,
      maxBatches,
      now: input.now,
      onQuarantinedLeaf: input.onQuarantinedLeaf,
      totals: input.totals,
    });
  } catch (drainError) {
    const recoveredSigned = await recoverSignOnDrainFailure({
      db,
      logId: input.logId,
      now: input.now,
      signCheckpoint: input.signCheckpoint,
      signingKey: input.signingKey,
    });
    if (recoveredSigned && input.totals) {
      input.totals.signedLogs = 1;
    }
    throw drainError;
  }

  const signResult = await signTransparencyLogFrontier(db, {
    logId: input.logId,
    now: input.now,
    signCheckpoint: input.signCheckpoint,
    signingKey: input.signingKey,
  });

  return { ...drained, logId: input.logId, signResult };
}
