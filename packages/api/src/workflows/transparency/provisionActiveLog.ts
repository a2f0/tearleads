import { createHash } from "node:crypto";
import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  organizations,
  transparencyLogs,
  users,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { deriveC2spLogVkeyFromSeed } from "./c2spNote";
import { sequenceAndSignTransparencyLog } from "./checkpointSigner";
import {
  readTransparencySigningConfigFromEnv,
  type TransparencyLogSigningKeyConfig,
  type TransparencyLogWitnessPolicyConfig,
  validateTransparencyEnvConfig,
  validateTransparencyWitnessPolicy,
} from "./config";
import { findFirstPendingTransparencyLeafSeq } from "./pendingQueue";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

export interface EnsureActiveTransparencyLogResult {
  readonly c2spLogVkey: string | null;
  readonly logId: string;
  readonly logKeyFingerprint: string;
  readonly status: "created" | "verified";
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const GREENFIELD_PROVISION_LOCK_KEY = 0x54524c47;

async function assertEmptyDatabaseForGreenfieldLog(
  tx: DatabaseTransaction,
  logId: string,
): Promise<void> {
  const [existingLog] = await tx
    .select({ logId: transparencyLogs.logId })
    .from(transparencyLogs)
    .limit(1);
  if (existingLog) {
    throw new Error(
      `Refusing to auto-provision greenfield transparency log '${logId}' at tree size 0 because transparency_logs already contains '${existingLog.logId}'; log rotation or cutover requires importing a genesis snapshot with sourceCheckpoint`,
    );
  }
  const [existingUser] = await tx.select({ id: users.id }).from(users).limit(1);
  if (existingUser) {
    throw new Error(
      `Refusing to auto-provision greenfield transparency log '${logId}' at tree size 0 on a populated database (users exist); enabling transparency on an existing tier requires importing a genesis snapshot`,
    );
  }
  const [existingOrg] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .limit(1);
  if (existingOrg) {
    throw new Error(
      `Refusing to auto-provision greenfield transparency log '${logId}' at tree size 0 on a populated database (organizations exist); enabling transparency on an existing tier requires importing a genesis snapshot`,
    );
  }
}

function verifyExistingTransparencyLog(
  logId: string,
  existing: {
    readonly c2spLogVkey: string | null;
    readonly logKeyFingerprint: string;
    readonly status: string;
  },
  expected: {
    readonly c2spLogVkey: string | null;
    readonly logKeyFingerprint: string;
  },
): EnsureActiveTransparencyLogResult {
  if (existing.status !== "active") {
    throw new Error(
      `Transparency log '${logId}' exists with status '${existing.status}'; TRANSPARENCY_ACTIVE_LOG_ID must reference an active log`,
    );
  }
  if (existing.logKeyFingerprint !== expected.logKeyFingerprint) {
    throw new Error(
      `Transparency log '${logId}' ML-DSA-87 key fingerprint does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
    );
  }
  if (existing.c2spLogVkey !== expected.c2spLogVkey) {
    throw new Error(
      `Transparency log '${logId}' c2spLogVkey does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
    );
  }
  return {
    c2spLogVkey: expected.c2spLogVkey,
    logId,
    logKeyFingerprint: expected.logKeyFingerprint,
    status: "verified",
  };
}

/**
 * Ensures `transparency_logs` holds an `active` row for `logId` whose ML-DSA-87
 * key fingerprint and optional C2SP Ed25519 verifier key match `signingKey`.
 *
 * - On an existing row, verifies `status === "active"` and exact key identity
 *   (`status: "verified"`), failing closed if the row is `draft`/`frozen`/
 *   `retired`/`aborted` or if the configured signing seeds do not match.
 * - On an unknown `logId`, inserts a greenfield `active` row at tree size 0
 *   (`status: "created"`) ONLY when `users`, `organizations`, and
 *   `transparency_logs` are all empty; populated databases and cutovers must
 *   import a genesis snapshot with `sourceCheckpoint` per ADR rule 5.
 */
export async function ensureActiveTransparencyLog(
  database: ApiDatabase,
  input: {
    readonly logId: string;
    readonly signingKey: TransparencyLogSigningKeyConfig;
    readonly witnessPolicy?: TransparencyLogWitnessPolicyConfig | undefined;
  },
): Promise<EnsureActiveTransparencyLogResult> {
  const { logId, signingKey, witnessPolicy } = input;
  if (signingKey.logId !== logId) {
    throw new Error(
      `Signing key logId '${signingKey.logId}' does not match active transparency log '${logId}'`,
    );
  }
  const logKeyFingerprint = sha256Hex(signingKey.mlDsa87PublicKey);
  const derivedC2sp =
    signingKey.c2spEd25519Seed === undefined
      ? null
      : deriveC2spLogVkeyFromSeed(logId, signingKey.c2spEd25519Seed);
  const expectedC2spLogVkey = derivedC2sp?.c2spLogVkey ?? null;

  if (witnessPolicy !== undefined) {
    if (derivedC2sp === null) {
      throw new Error(
        `Transparency log '${logId}' configures witnesses but is missing c2spEd25519SeedBase64`,
      );
    }
    validateTransparencyWitnessPolicy(witnessPolicy, derivedC2sp.publicKey);
  }

  return database.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${GREENFIELD_PROVISION_LOCK_KEY})`,
    );
    const [existing] = await tx
      .select({
        c2spLogVkey: transparencyLogs.c2spLogVkey,
        logKeyFingerprint: transparencyLogs.logKeyFingerprint,
        status: transparencyLogs.status,
      })
      .from(transparencyLogs)
      .where(eq(transparencyLogs.logId, logId))
      .limit(1);

    if (existing) {
      return verifyExistingTransparencyLog(logId, existing, {
        c2spLogVkey: expectedC2spLogVkey,
        logKeyFingerprint,
      });
    }

    await assertEmptyDatabaseForGreenfieldLog(tx, logId);
    await tx.insert(transparencyLogs).values({
      c2spLogVkey: expectedC2spLogVkey,
      genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
      genesisTreeSize: 0,
      logId,
      logKeyFingerprint,
      sequencedLogRoot: RFC6962_EMPTY_TREE_HASH,
      sequencedTreeSize: 0,
      signedTreeSize: 0,
      status: "active",
      witnessedTreeSize: 0,
    });
    return {
      c2spLogVkey: expectedC2spLogVkey,
      logId,
      logKeyFingerprint,
      status: "created",
    };
  });
}

/**
 * Validates transparency environment settings and ensures the active log row
 * exists and is `active` with matching keys when `TRANSPARENCY_ACTIVE_LOG_ID`
 * is configured. Returns `null` when transparency emission is disabled.
 */
export async function ensureActiveTransparencyLogFromEnv(
  database: ApiDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnsureActiveTransparencyLogResult | null> {
  const { activeLogId, witnessConfigs } = validateTransparencyEnvConfig(env);
  if (activeLogId === null) {
    return null;
  }
  const signingConfigs = readTransparencySigningConfigFromEnv(env);
  const signingKey = signingConfigs.get(activeLogId);
  if (!signingKey) {
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID (${activeLogId}) has no matching signing key`,
    );
  }
  return ensureActiveTransparencyLog(database, {
    logId: activeLogId,
    signingKey,
    witnessPolicy: witnessConfigs.get(activeLogId),
  });
}

const MAX_FREEZE_DRAIN_ROUNDS = 64;

async function drainActiveLogFully(
  database: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly maxBatchesPerCall?: number | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
  },
): Promise<void> {
  for (let pass = 0; pass < MAX_FREEZE_DRAIN_ROUNDS; pass += 1) {
    const outcome = await sequenceAndSignTransparencyLog(database, {
      batchSize: input.batchSize,
      logId: input.logId,
      maxBatches: input.maxBatchesPerCall,
      signingKey: input.signingKey,
    });
    if (!outcome.hasMorePending) {
      return;
    }
  }
  throw new Error(
    `Active transparency log '${input.logId}' still has pending leaves after ${MAX_FREEZE_DRAIN_ROUNDS} drain passes`,
  );
}

async function tryFreezeActiveLogUnderLock(
  database: ApiDatabase,
  logId: string,
  hasSigningKey: boolean,
): Promise<"already_inactive" | "frozen" | "needs_drain"> {
  return database.transaction(async (tx) => {
    // FOR UPDATE serializes against enqueuePendingTransparencyLeaves's
    // `WHERE status = 'active' FOR KEY SHARE` join, so any racing enqueue
    // either commits before this check (and triggers another drain round) or
    // re-checks `status = 'active'` after freeze commits and inserts 0 rows.
    const [locked] = await tx
      .select()
      .from(transparencyLogs)
      .where(eq(transparencyLogs.logId, logId))
      .for("update");
    if (locked?.status !== "active") {
      return "already_inactive";
    }
    const pendingExists =
      (await findFirstPendingTransparencyLeafSeq(tx, logId)) !== null;
    const unsignedFrontier =
      locked.sequencedTreeSize > locked.signedTreeSize ||
      (locked.sequencedTreeSize > 0 && locked.signedCheckpoint === null);
    if (pendingExists || unsignedFrontier) {
      if (!hasSigningKey) {
        throw new Error(
          `Cannot freeze active transparency log '${logId}' with pending or unsigned leaves without a signing key in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
        );
      }
      return "needs_drain";
    }
    await tx
      .update(transparencyLogs)
      .set({ status: "frozen", updatedAt: new Date() })
      .where(eq(transparencyLogs.logId, logId));
    return "frozen";
  });
}

async function freezeSingleActiveLog(
  database: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly maxBatchesPerCall?: number | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig | undefined;
  },
): Promise<boolean> {
  for (let round = 0; round < MAX_FREEZE_DRAIN_ROUNDS; round += 1) {
    if (input.signingKey !== undefined) {
      await drainActiveLogFully(database, {
        batchSize: input.batchSize,
        logId: input.logId,
        maxBatchesPerCall: input.maxBatchesPerCall,
        signingKey: input.signingKey,
      });
    }
    const state = await tryFreezeActiveLogUnderLock(
      database,
      input.logId,
      input.signingKey !== undefined,
    );
    if (state === "frozen") return true;
    if (state === "already_inactive") return false;
  }
  throw new Error(
    `Failed to freeze active transparency log '${input.logId}' after ${MAX_FREEZE_DRAIN_ROUNDS} rounds while writes remained active`,
  );
}

/**
 * Pre-publish guard when `TRANSPARENCY_ACTIVE_LOG_ID` is unset:
 * - When `expectOptOut` is `false`, refuses if any `active` log row remains in
 *   `transparency_logs` (catching an interrupted prior opt-out so a later
 *   deploy cannot leave an active log with emission disabled).
 * - When `expectOptOut` is `true` (`TRANSPARENCY_ACTIVE_LOG_ID_RESET=1`),
 *   verifies before secret deletion/publication that EVERY `active` row
 *   (regardless of current queue depth, since the live Worker can keep
 *   enqueuing until `secret-delete`) has a signing key whose ML-DSA-87
 *   fingerprint and optional `c2spLogVkey` match the row.
 */
export async function assertDisabledTransparencyLogReady(
  database: ApiDatabase,
  options: {
    readonly expectOptOut: boolean;
    readonly signingConfigs?:
      | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
      | undefined;
  },
): Promise<void> {
  const activeRows = await database
    .select({
      c2spLogVkey: transparencyLogs.c2spLogVkey,
      logId: transparencyLogs.logId,
      logKeyFingerprint: transparencyLogs.logKeyFingerprint,
      status: transparencyLogs.status,
    })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.status, "active"));

  if (activeRows.length === 0) {
    return;
  }
  if (!options.expectOptOut) {
    const ids = activeRows.map((row) => row.logId).join(", ");
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID is unset, but transparency_logs still has active row(s): ${ids}. Restore TRANSPARENCY_ACTIVE_LOG_ID or rerun with TRANSPARENCY_ACTIVE_LOG_ID_RESET=1 to drain and freeze them cleanly.`,
    );
  }
  for (const row of activeRows) {
    const signingKey = options.signingConfigs?.get(row.logId);
    if (signingKey === undefined) {
      throw new Error(
        `Cannot disable TRANSPARENCY_ACTIVE_LOG_ID: active log '${row.logId}' has no matching signing key in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
      );
    }
    const derivedC2sp =
      signingKey.c2spEd25519Seed === undefined
        ? null
        : deriveC2spLogVkeyFromSeed(row.logId, signingKey.c2spEd25519Seed);
    verifyExistingTransparencyLog(row.logId, row, {
      c2spLogVkey: derivedC2sp?.c2spLogVkey ?? null,
      logKeyFingerprint: sha256Hex(signingKey.mlDsa87PublicKey),
    });
  }
}

/**
 * Fully drains and signs queued pending leaves for each currently `active` row
 * in `transparency_logs`, then atomically verifies zero remaining pending or
 * unsigned state under a `FOR UPDATE` row lock (blocking concurrent FK
 * pending-leaf inserts) before transitioning the row to `frozen`.
 *
 * Refuses to freeze any log that still has pending or unsigned leaves when its
 * signing key is missing.
 */
export async function freezeActiveTransparencyLogs(
  database: ApiDatabase,
  options: {
    readonly batchSize?: number | undefined;
    readonly logIds?: readonly string[] | undefined;
    readonly maxBatchesPerCall?: number | undefined;
    readonly signingConfigs?:
      | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
      | undefined;
  } = {},
): Promise<readonly string[]> {
  const filter =
    options.logIds === undefined
      ? eq(transparencyLogs.status, "active")
      : and(
          eq(transparencyLogs.status, "active"),
          inArray(transparencyLogs.logId, [...options.logIds]),
        );
  const activeRows =
    options.logIds?.length === 0
      ? []
      : await database
          .select({ logId: transparencyLogs.logId })
          .from(transparencyLogs)
          .where(filter);

  const frozenIds: string[] = [];
  for (const { logId } of activeRows) {
    const froze = await freezeSingleActiveLog(database, {
      batchSize: options.batchSize,
      logId,
      maxBatchesPerCall: options.maxBatchesPerCall,
      signingKey: options.signingConfigs?.get(logId),
    });
    if (froze) {
      frozenIds.push(logId);
    }
  }
  return frozenIds;
}
