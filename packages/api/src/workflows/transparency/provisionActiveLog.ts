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
import { eq, sql } from "drizzle-orm";
import { deriveC2spLogVkeyFromSeed } from "./c2spNote";
import { sequenceAndSignTransparencyLog } from "./checkpointSigner";
import {
  readTransparencySigningConfigFromEnv,
  type TransparencyLogSigningKeyConfig,
  type TransparencyLogWitnessPolicyConfig,
  validateTransparencyEnvConfig,
  validateTransparencyWitnessPolicy,
} from "./config";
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

/**
 * Drains and signs queued pending leaves for each currently `active` row in
 * `transparency_logs` (when its signing key is supplied) and transitions those
 * rows to `frozen` on an explicit `TRANSPARENCY_ACTIVE_LOG_ID_RESET=1` opt-out,
 * preventing both stranded pending leaves and silent re-enablement of the same
 * `logId` after unlogged writes would have created a lineage gap.
 */
export async function freezeActiveTransparencyLogs(
  database: ApiDatabase,
  options: {
    readonly signingConfigs?:
      | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
      | undefined;
  } = {},
): Promise<readonly string[]> {
  const activeRows = await database
    .select({ logId: transparencyLogs.logId })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.status, "active"));

  for (const { logId } of activeRows) {
    const signingKey = options.signingConfigs?.get(logId);
    if (signingKey) {
      await sequenceAndSignTransparencyLog(database, { logId, signingKey });
    }
  }

  const updated = await database
    .update(transparencyLogs)
    .set({ status: "frozen", updatedAt: new Date() })
    .where(eq(transparencyLogs.status, "active"))
    .returning({ logId: transparencyLogs.logId });
  return updated.map((row) => row.logId);
}
