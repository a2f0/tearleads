#!/usr/bin/env bun

export type ReleaseManifestTier = "prod" | "staging";

const MANIFEST_KEYS = ["globalLog", "orgShards", "tier", "version"] as const;
const LOG_KEYS = [
  "c2spEd25519PublicKey",
  "genesisAnchor",
  "logId",
  "logMlDsa87PublicKey",
  "maxColludingFaults",
  "requiredWitnesses",
  "witnesses",
] as const;
const GENESIS_KEYS = ["logRoot", "sourceCheckpoint", "treeSize"] as const;
const SOURCE_KEYS = ["breakGlassDr", "logId", "logRoot", "treeSize"] as const;
const WITNESS_KEYS = ["algorithm", "publicKey", "witnessId"] as const;
const WITNESS_ALGORITHMS = new Set([
  "ed25519-cosignature-v1",
  "tearleads-ml-dsa-87",
]);
const HEX_DIGEST_RE = /^[0-9a-f]{64}$/;

type ShapeOf<Keys extends readonly string[]> = Partial<
  Record<Keys[number], unknown>
>;

type SourceCheckpointShape = ShapeOf<typeof SOURCE_KEYS>;
type GenesisAnchorShape = ShapeOf<typeof GENESIS_KEYS>;
type WitnessShape = ShapeOf<typeof WITNESS_KEYS>;
type TrustedLogShape = ShapeOf<typeof LOG_KEYS>;
type ManifestShape = ShapeOf<typeof MANIFEST_KEYS>;

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isHexDigest(value: unknown): value is string {
  return typeof value === "string" && HEX_DIGEST_RE.test(value);
}

function exactKeysProblem(
  value: unknown,
  expected: readonly string[],
  label: string,
): string | null {
  if (!isObject(value)) return `${label} must be a JSON object`;
  const actual = Object.keys(value).sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    return `${label} must have exact keys [${expected.join(", ")}]`;
  }
  return null;
}

function validateSourceCheckpoint(
  value: unknown,
  label: string,
): string | null {
  if (value === null) return null;
  const src = value as SourceCheckpointShape;
  return (
    exactKeysProblem(value, SOURCE_KEYS, label) ??
    (typeof src.breakGlassDr !== "boolean"
      ? `${label}.breakGlassDr must be a boolean`
      : !isNonEmptyString(src.logId)
        ? `${label}.logId must be a non-empty string`
        : !isHexDigest(src.logRoot)
          ? `${label}.logRoot must be a 64-character lowercase hex digest`
          : !isNonNegativeSafeInt(src.treeSize) || src.treeSize < 1
            ? `${label}.treeSize must be a positive safe integer`
            : null)
  );
}

function validateGenesisAnchor(value: unknown, label: string): string | null {
  const genesis = value as GenesisAnchorShape;
  return (
    exactKeysProblem(value, GENESIS_KEYS, label) ??
    (!isNonNegativeSafeInt(genesis.treeSize)
      ? `${label}.treeSize must be a non-negative safe integer`
      : !isHexDigest(genesis.logRoot)
        ? `${label}.logRoot must be a 64-character lowercase hex digest`
        : genesis.treeSize === 0 && genesis.sourceCheckpoint !== null
          ? `${label}.sourceCheckpoint must be null when treeSize is 0`
          : genesis.treeSize > 0 && genesis.sourceCheckpoint === null
            ? `${label}.sourceCheckpoint is required when treeSize > 0`
            : validateSourceCheckpoint(
                genesis.sourceCheckpoint,
                `${label}.sourceCheckpoint`,
              ))
  );
}

function validateWitness(value: unknown, label: string): string | null {
  const witness = value as WitnessShape;
  return (
    exactKeysProblem(value, WITNESS_KEYS, label) ??
    (!isNonEmptyString(witness.witnessId)
      ? `${label}.witnessId must be a non-empty string`
      : typeof witness.algorithm !== "string" ||
          !WITNESS_ALGORITHMS.has(witness.algorithm)
        ? `${label}.algorithm is unsupported`
        : !isNonEmptyString(witness.publicKey)
          ? `${label}.publicKey must be a non-empty string`
          : null)
  );
}

function validateWitnessList(
  witnesses: unknown,
  required: unknown,
  faults: unknown,
  label: string,
): string | null {
  if (!Array.isArray(witnesses) || witnesses.length === 0) {
    return `${label}.witnesses must be a non-empty array`;
  }
  for (let i = 0; i < witnesses.length; i += 1) {
    const err = validateWitness(witnesses[i], `${label}.witnesses[${i}]`);
    if (err !== null) return err;
  }
  if (
    !isNonNegativeSafeInt(required) ||
    required < 1 ||
    required > witnesses.length
  ) {
    return `${label}.requiredWitnesses must satisfy 1 <= M <= witnesses.length`;
  }
  if (
    !isNonNegativeSafeInt(faults) ||
    2 * required - witnesses.length <= faults
  ) {
    return `${label}.maxColludingFaults violates quorum intersection 2M - N > f`;
  }
  return null;
}

function validateTrustedLog(value: unknown, label: string): string | null {
  const log = value as TrustedLogShape;
  return (
    exactKeysProblem(value, LOG_KEYS, label) ??
    (!isNonEmptyString(log.logId)
      ? `${label}.logId must be a non-empty string`
      : !isNonEmptyString(log.logMlDsa87PublicKey)
        ? `${label}.logMlDsa87PublicKey must be a non-empty string`
        : log.c2spEd25519PublicKey !== null &&
            !isNonEmptyString(log.c2spEd25519PublicKey)
          ? `${label}.c2spEd25519PublicKey must be null or a non-empty string`
          : (validateGenesisAnchor(
              log.genesisAnchor,
              `${label}.genesisAnchor`,
            ) ??
            validateWitnessList(
              log.witnesses,
              log.requiredWitnesses,
              log.maxColludingFaults,
              label,
            )))
  );
}

export function normalizeReleaseManifestTier(raw: string): ReleaseManifestTier {
  if (raw === "staging") return "staging";
  if (raw === "prod" || raw === "production") return "prod";
  throw new Error(`Unknown release tier for transparency manifest: ${raw}`);
}

/**
 * Validates an optional release-time transparency trust manifest JSON string
 * before bundling. Blank/unset returns `null` (rollout opt-in). Non-empty
 * values must match the strict Rust `TransparencyTrustManifest` v1 wire shape
 * (exact keys, tier match, genesis anchor, witness list, quorum intersection),
 * catching unquoted dotenv values, truncated schemas, or cross-tier leaks early.
 */
export function validateTransparencyManifestJson(
  raw: string | undefined,
  expectedTier: ReleaseManifestTier,
): string | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "must be valid JSON (check single quotes in dotenv files)";
  }
  const keyError = exactKeysProblem(parsed, MANIFEST_KEYS, "manifest");
  if (keyError !== null) return keyError;
  const manifest = parsed as ManifestShape;
  if (manifest.version !== 1) return "must have version 1";
  if (manifest.tier !== expectedTier) {
    return `tier must be "${expectedTier}" (got ${JSON.stringify(manifest.tier)})`;
  }
  const globalError = validateTrustedLog(manifest.globalLog, "globalLog");
  if (globalError !== null) return globalError;
  if (!isObject(manifest.orgShards)) {
    return "orgShards must be a JSON object";
  }
  for (const [orgId, shard] of Object.entries(manifest.orgShards)) {
    const shardError = validateTrustedLog(shard, `orgShards.${orgId}`);
    if (shardError !== null) return shardError;
  }
  return null;
}

if (import.meta.main) {
  const [tierArg, envName = "BUN_PUBLIC_TRANSPARENCY_TRUST_MANIFEST_JSON"] =
    process.argv.slice(2);
  if (!tierArg) {
    console.error(
      "Usage: bun scripts/lib/validateTransparencyManifestEnv.ts <staging|prod|production> [envVarName]",
    );
    process.exit(1);
  }
  const expectedTier = normalizeReleaseManifestTier(tierArg);
  const problem = validateTransparencyManifestJson(
    process.env[envName],
    expectedTier,
  );
  if (problem !== null) {
    console.error(`Invalid ${envName}: ${problem}.`);
    process.exit(1);
  }
}
