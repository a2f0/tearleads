import { createHash } from "node:crypto";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import { transparencyLogs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { deriveC2spLogVkeyFromSeed } from "./c2spNote";
import {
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

/**
 * Ensures `transparency_logs` holds an `active` row for `logId` whose ML-DSA-87
 * key fingerprint and optional C2SP Ed25519 verifier key match `signingKey`.
 *
 * - On an empty database (initial deploy or post-reset deploy), inserts the
 *   greenfield `active` row at tree size 0 (`status: "created"`).
 * - On an existing row, verifies `status === "active"` and exact key identity
 *   (`status: "verified"`), failing closed if the row is `draft`/`frozen`/
 *   `retired`/`aborted` or if the configured signing seeds do not match.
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
    const inserted = await tx
      .insert(transparencyLogs)
      .values({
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
      })
      .onConflictDoNothing({ target: transparencyLogs.logId })
      .returning({ logId: transparencyLogs.logId });

    if (inserted.length > 0) {
      return {
        c2spLogVkey: expectedC2spLogVkey,
        logId,
        logKeyFingerprint,
        status: "created",
      };
    }

    const [existing] = await tx
      .select({
        c2spLogVkey: transparencyLogs.c2spLogVkey,
        logKeyFingerprint: transparencyLogs.logKeyFingerprint,
        status: transparencyLogs.status,
      })
      .from(transparencyLogs)
      .where(eq(transparencyLogs.logId, logId))
      .limit(1);

    if (!existing) {
      throw new Error(
        `Transparency log '${logId}' could not be loaded after conflict`,
      );
    }
    if (existing.status !== "active") {
      throw new Error(
        `Transparency log '${logId}' exists with status '${existing.status}'; TRANSPARENCY_ACTIVE_LOG_ID must reference an active log`,
      );
    }
    if (existing.logKeyFingerprint !== logKeyFingerprint) {
      throw new Error(
        `Transparency log '${logId}' ML-DSA-87 key fingerprint does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
      );
    }
    if (existing.c2spLogVkey !== expectedC2spLogVkey) {
      throw new Error(
        `Transparency log '${logId}' c2spLogVkey does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
      );
    }

    return {
      c2spLogVkey: expectedC2spLogVkey,
      logId,
      logKeyFingerprint,
      status: "verified",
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
  const { activeLogId, signingConfigs, witnessConfigs } =
    validateTransparencyEnvConfig(env);
  if (activeLogId === null) {
    return null;
  }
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
