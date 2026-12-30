import { createHash } from "node:crypto";
import { createTransparencyClient } from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  generateSigningKeyPair,
  isKeyingCanonicalJson,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import { deriveC2spLogVkeyFromSeed } from "./c2spNote";
import {
  type TransparencyLogSigningSeedConfig,
  type TransparencyLogWitnessPolicyConfig,
  validateTransparencyEnvConfig,
} from "./configValidation";
import {
  parseValidatedTransparencyManifest,
  type TransparencyManifestGenesisAnchor,
  type TransparencyManifestTier,
  type TransparencyManifestTrustedLog,
  type TransparencyManifestWitness,
  type TransparencyTrustManifest,
} from "./exportManifestSchema";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

/**
 * Maximum UTF-8 byte length permitted for a release-bundled trust manifest
 * (matches `packages/core/scripts/validateTransparencyManifestEnv.ts`).
 */
const MAX_RELEASE_MANIFEST_BYTES = 48 * 1024;

export interface TransparencyManifestOrgShardSpec {
  readonly genesisAnchor?: TransparencyManifestGenesisAnchor | undefined;
  readonly logId: string;
}

export interface DeriveTransparencyTrustManifestOptions {
  readonly genesisAnchor?: TransparencyManifestGenesisAnchor | undefined;
  readonly logId?: string | undefined;
  readonly orgShards?:
    | Readonly<Record<string, TransparencyManifestOrgShardSpec>>
    | undefined;
  readonly tier: TransparencyManifestTier;
}

export interface VerifyClientManifestOptions
  extends Omit<DeriveTransparencyTrustManifestOptions, "orgShards"> {
  readonly orgShardGenesisAnchors?:
    | Readonly<Record<string, TransparencyManifestGenesisAnchor>>
    | undefined;
}

export interface DerivedTransparencyTrustManifestResult {
  readonly c2spLogVkey: string;
  readonly logId: string;
  readonly logKeyFingerprint: string;
  readonly manifest: TransparencyTrustManifest;
  readonly manifestJson: string;
  readonly tier: TransparencyManifestTier;
}

export interface VerifyClientManifestResult {
  readonly genesisTreeSize: number;
  readonly logId: string;
  readonly logKeyFingerprint: string;
  readonly maxColludingFaults: number;
  readonly orgShardCount: number;
  readonly requiredWitnesses: number;
  readonly tier: TransparencyManifestTier;
  readonly witnessCount: number;
}

const GREENFIELD_GENESIS_ANCHOR: TransparencyManifestGenesisAnchor = {
  logRoot: RFC6962_EMPTY_TREE_HASH,
  sourceCheckpoint: null,
  treeSize: 0,
};

const transparencyClient = createTransparencyClient(defaultCoreTransport);

function zeroizeSigningSeeds(
  seeds: ReadonlyMap<string, TransparencyLogSigningSeedConfig>,
): void {
  for (const seed of seeds.values()) {
    seed.mlDsa87Seed.fill(0);
    seed.c2spEd25519Seed?.fill(0);
  }
}

function validateManifestWithCore(
  manifestJson: string,
  expectedTier: TransparencyManifestTier,
): void {
  const byteLength = Buffer.byteLength(manifestJson, "utf8");
  if (byteLength > MAX_RELEASE_MANIFEST_BYTES) {
    throw new Error(
      `Transparency trust manifest exceeds ${MAX_RELEASE_MANIFEST_BYTES}-byte release limit (got ${byteLength} bytes)`,
    );
  }
  const { outcome } = transparencyClient.validateTransparencyTrustManifest({
    expectedTier,
    manifestJson,
  });
  if (outcome.case === "valid") return;
  if (outcome.case === "refusal") {
    throw new Error(
      `Transparency trust manifest failed core validation: ${outcome.value.message}`,
    );
  }
  throw new Error(
    "Transparency trust manifest validation returned an empty response from @tearleads/core",
  );
}

function deriveTrustedLogEntry(input: {
  readonly genesisAnchor: TransparencyManifestGenesisAnchor;
  readonly logId: string;
  readonly signingSeed: TransparencyLogSigningSeedConfig;
  readonly witnessPolicy: TransparencyLogWitnessPolicyConfig;
}) {
  const { genesisAnchor, logId, signingSeed, witnessPolicy } = input;
  if (signingSeed.c2spEd25519Seed === undefined) {
    throw new Error(
      `Transparency log '${logId}' is missing c2spEd25519SeedBase64 in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
    );
  }
  const { signingPrivateKey, signingPublicKey } = generateSigningKeyPair(
    signingSeed.mlDsa87Seed,
  );
  try {
    const logKeyFingerprint = createHash("sha256")
      .update(signingPublicKey)
      .digest("hex");
    const { c2spLogVkey, publicKey: c2spPublicKey } = deriveC2spLogVkeyFromSeed(
      logId,
      signingSeed.c2spEd25519Seed,
    );
    const witnesses: TransparencyManifestWitness[] = [
      ...witnessPolicy.witnesses,
    ]
      .sort((a, b) =>
        a.witnessId < b.witnessId ? -1 : a.witnessId > b.witnessId ? 1 : 0,
      )
      .map((witness) => ({
        algorithm: "ed25519-cosignature-v1",
        publicKey: Buffer.from(witness.ed25519PublicKey).toString("base64"),
        witnessId: witness.witnessId,
      }));
    const trustedLog: TransparencyManifestTrustedLog = {
      c2spEd25519PublicKey: Buffer.from(c2spPublicKey).toString("base64"),
      genesisAnchor,
      logId,
      logMlDsa87PublicKey: Buffer.from(signingPublicKey).toString("base64"),
      maxColludingFaults: witnessPolicy.maxColludingFaults,
      requiredWitnesses: witnessPolicy.requiredWitnesses,
      witnesses,
    };
    return { c2spLogVkey, logKeyFingerprint, trustedLog };
  } finally {
    signingPrivateKey.fill(0);
  }
}

function resolveTargetLogId(
  explicitLogId: string | undefined,
  activeLogId: string | null,
): string {
  const targetLogId = explicitLogId ?? activeLogId;
  if (targetLogId === null || targetLogId.length === 0) {
    throw new Error(
      "TRANSPARENCY_ACTIVE_LOG_ID is not configured (or pass --log-id)",
    );
  }
  return targetLogId;
}

function deriveConfiguredLogFromValidated(
  validated: ReturnType<typeof validateTransparencyEnvConfig>,
  logId: string,
  subject: string,
  genesisAnchor: TransparencyManifestGenesisAnchor,
) {
  const signingSeed = validated.signingSeeds.get(logId);
  if (signingSeed === undefined) {
    throw new Error(
      `${subject} '${logId}' has no entry in TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
    );
  }
  const witnessPolicy = validated.witnessConfigs.get(logId);
  if (witnessPolicy === undefined) {
    throw new Error(
      `${subject} '${logId}' has no entry in TRANSPARENCY_WITNESS_CONFIG_JSON`,
    );
  }
  return deriveTrustedLogEntry({
    genesisAnchor,
    logId,
    signingSeed,
    witnessPolicy,
  });
}

function resolveExpectedGenesisAnchor(
  targetLogId: string,
  tier: TransparencyManifestTier,
  explicitGenesisAnchor: TransparencyManifestGenesisAnchor | undefined,
): TransparencyManifestGenesisAnchor {
  const defaultLogId = `transparency.tearleads.com/v1/${tier}`;
  const isDefault = targetLogId === defaultLogId;
  const isTierCutover =
    targetLogId.startsWith(`${defaultLogId}/`) &&
    !targetLogId.startsWith(`${defaultLogId}/shards/`);
  if (!isDefault && !isTierCutover) {
    throw new Error(
      `Global transparency logId '${targetLogId}' does not match deployment tier '${tier}'`,
    );
  }
  if (explicitGenesisAnchor !== undefined) return explicitGenesisAnchor;
  if (isDefault) return GREENFIELD_GENESIS_ANCHOR;
  throw new Error(
    `Non-default transparency logId '${targetLogId}' requires an explicit genesisAnchor (--genesis-tree-size, --genesis-log-root, and --source-checkpoint-json, or --genesis-tree-size 0 for a greenfield cutover)`,
  );
}

function assertNoUnpinnedTierShards(
  validated: ReturnType<typeof validateTransparencyEnvConfig>,
  tier: TransparencyManifestTier,
  pinnedShardLogIds: ReadonlySet<string>,
): void {
  const shardPrefix = `transparency.tearleads.com/v1/${tier}/shards/`;
  for (const logId of validated.signingSeeds.keys()) {
    if (logId.startsWith(shardPrefix) && !pinnedShardLogIds.has(logId)) {
      throw new Error(
        `API env configures org shard '${logId}' which is not pinned in orgShards`,
      );
    }
  }
}

/**
 * Derives a canonical `TransparencyTrustManifest` JSON string directly from
 * API transparency worker environment variables (`TRANSPARENCY_ACTIVE_LOG_ID`,
 * `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`, `TRANSPARENCY_WITNESS_CONFIG_JSON`),
 * validates the output through Rust `@tearleads/core`, refuses silently
 * omitting tier org shards configured in env, and zeroizes all secret buffers.
 */
export function deriveTransparencyTrustManifestFromEnv(
  env: NodeJS.ProcessEnv,
  options: DeriveTransparencyTrustManifestOptions,
): DerivedTransparencyTrustManifestResult {
  const validated = validateTransparencyEnvConfig(env);
  try {
    const targetLogId = resolveTargetLogId(
      options.logId,
      validated.activeLogId,
    );
    const genesisAnchor = resolveExpectedGenesisAnchor(
      targetLogId,
      options.tier,
      options.genesisAnchor,
    );
    const { c2spLogVkey, logKeyFingerprint, trustedLog } =
      deriveConfiguredLogFromValidated(
        validated,
        targetLogId,
        "Transparency log",
        genesisAnchor,
      );

    const orgShards: Record<string, TransparencyManifestTrustedLog> = {};
    const pinnedShardLogIds = new Set<string>();
    for (const [orgId, shardSpec] of Object.entries(options.orgShards ?? {})) {
      pinnedShardLogIds.add(shardSpec.logId);
      orgShards[orgId] = deriveConfiguredLogFromValidated(
        validated,
        shardSpec.logId,
        `orgShards.${orgId} log`,
        shardSpec.genesisAnchor ?? GREENFIELD_GENESIS_ANCHOR,
      ).trustedLog;
    }
    assertNoUnpinnedTierShards(validated, options.tier, pinnedShardLogIds);

    const manifest: TransparencyTrustManifest = {
      globalLog: trustedLog,
      orgShards,
      tier: options.tier,
      version: 1,
    };
    if (!isKeyingCanonicalJson(manifest)) {
      throw new Error(
        "Derived transparency trust manifest is not valid canonical JSON",
      );
    }
    const manifestJson = serializeKeyingCanonicalJson(manifest);
    validateManifestWithCore(manifestJson, options.tier);
    return {
      c2spLogVkey,
      logId: targetLogId,
      logKeyFingerprint,
      manifest,
      manifestJson,
      tier: options.tier,
    };
  } finally {
    zeroizeSigningSeeds(validated.signingSeeds);
  }
}

function readWitnessMap(
  witnesses: readonly TransparencyManifestWitness[],
  label: string,
): ReadonlyMap<string, TransparencyManifestWitness> {
  const result = new Map<string, TransparencyManifestWitness>();
  for (const w of witnesses) {
    if (result.has(w.witnessId)) {
      throw new Error(`${label} contains duplicate witness '${w.witnessId}'`);
    }
    result.set(w.witnessId, w);
  }
  return result;
}

function assertGenesisAnchorMatches(
  actual: TransparencyManifestGenesisAnchor,
  expected: TransparencyManifestGenesisAnchor,
  label: string,
): void {
  if (
    actual.treeSize !== expected.treeSize ||
    actual.logRoot !== expected.logRoot
  ) {
    throw new Error(
      `${label}.genesisAnchor does not match expected genesis treeSize/logRoot`,
    );
  }
  const actualSrc = actual.sourceCheckpoint;
  const expectedSrc = expected.sourceCheckpoint;
  if (actualSrc === null && expectedSrc === null) return;
  if (
    actualSrc === null ||
    expectedSrc === null ||
    actualSrc.logId !== expectedSrc.logId ||
    actualSrc.treeSize !== expectedSrc.treeSize ||
    actualSrc.logRoot !== expectedSrc.logRoot ||
    actualSrc.breakGlassDr !== expectedSrc.breakGlassDr
  ) {
    throw new Error(
      `${label}.genesisAnchor.sourceCheckpoint does not match expected anchor`,
    );
  }
}

function assertWitnessListMatches(
  actual: readonly TransparencyManifestWitness[],
  expected: readonly TransparencyManifestWitness[],
  label: string,
): void {
  const actualWitnesses = readWitnessMap(actual, label);
  const expectedWitnesses = readWitnessMap(expected, label);
  if (actualWitnesses.size !== expectedWitnesses.size) {
    throw new Error(
      `${label}.witnesses count mismatch: client manifest has ${actualWitnesses.size}, API env has ${expectedWitnesses.size}`,
    );
  }
  for (const [witnessId, expectedWitness] of expectedWitnesses) {
    const actualWitness = actualWitnesses.get(witnessId);
    if (actualWitness === undefined) {
      throw new Error(
        `${label}.witnesses is missing API-configured witness '${witnessId}'`,
      );
    }
    if (
      actualWitness.algorithm !== expectedWitness.algorithm ||
      actualWitness.publicKey !== expectedWitness.publicKey
    ) {
      throw new Error(
        `${label}.witnesses entry '${witnessId}' does not match API witness public key`,
      );
    }
  }
}

function assertTrustedLogMatches(
  actual: TransparencyManifestTrustedLog,
  expected: TransparencyManifestTrustedLog,
  label: string,
): void {
  const checks: readonly [unknown, unknown, string][] = [
    [
      actual.logId,
      expected.logId,
      `${label}.logId mismatch: client manifest pins '${actual.logId}', API env configures '${expected.logId}'`,
    ],
    [
      actual.logMlDsa87PublicKey,
      expected.logMlDsa87PublicKey,
      `${label}.logMlDsa87PublicKey does not match API signing config for '${expected.logId}'`,
    ],
    [
      actual.c2spEd25519PublicKey,
      expected.c2spEd25519PublicKey,
      `${label}.c2spEd25519PublicKey does not match API signing config for '${expected.logId}'`,
    ],
    [
      actual.requiredWitnesses,
      expected.requiredWitnesses,
      `${label}.requiredWitnesses mismatch: client manifest has ${actual.requiredWitnesses}, API env has ${expected.requiredWitnesses}`,
    ],
    [
      actual.maxColludingFaults,
      expected.maxColludingFaults,
      `${label}.maxColludingFaults mismatch: client manifest has ${actual.maxColludingFaults}, API env has ${expected.maxColludingFaults}`,
    ],
  ];
  for (const [got, want, msg] of checks) {
    if (got !== want) throw new Error(msg);
  }
  assertWitnessListMatches(actual.witnesses, expected.witnesses, label);
  assertGenesisAnchorMatches(
    actual.genesisAnchor,
    expected.genesisAnchor,
    label,
  );
}

/**
 * Verifies a client `TransparencyTrustManifest` JSON string against Rust
 * `@tearleads/core` and API transparency worker env (active log, derived keys,
 * witness quorum, genesis anchors, and all tier org shards).
 */
export function verifyClientManifestMatchesApiEnv(
  clientManifestJson: string | undefined,
  env: NodeJS.ProcessEnv,
  options: VerifyClientManifestOptions,
): VerifyClientManifestResult {
  const trimmed = (clientManifestJson ?? "").trim();
  if (trimmed.length === 0) {
    throw new Error("Client transparency trust manifest is empty or unset");
  }
  validateManifestWithCore(trimmed, options.tier);
  const clientManifest = parseValidatedTransparencyManifest(trimmed);

  const validated = validateTransparencyEnvConfig(env);
  try {
    const targetLogId = resolveTargetLogId(
      options.logId,
      validated.activeLogId,
    );
    const expectedGenesisAnchor = resolveExpectedGenesisAnchor(
      targetLogId,
      options.tier,
      options.genesisAnchor,
    );
    const expectedGlobal = deriveConfiguredLogFromValidated(
      validated,
      targetLogId,
      "Transparency log",
      expectedGenesisAnchor,
    );
    assertTrustedLogMatches(
      clientManifest.globalLog,
      expectedGlobal.trustedLog,
      "globalLog",
    );

    const shardEntries = Object.entries(clientManifest.orgShards);
    const pinnedShardLogIds = new Set<string>();
    for (const [orgId, clientShard] of shardEntries) {
      pinnedShardLogIds.add(clientShard.logId);
      const expectedShardAnchor =
        options.orgShardGenesisAnchors?.[orgId] ?? GREENFIELD_GENESIS_ANCHOR;
      const expectedShard = deriveConfiguredLogFromValidated(
        validated,
        clientShard.logId,
        `orgShards.${orgId} log`,
        expectedShardAnchor,
      );
      assertTrustedLogMatches(
        clientShard,
        expectedShard.trustedLog,
        `orgShards.${orgId}`,
      );
    }
    assertNoUnpinnedTierShards(validated, options.tier, pinnedShardLogIds);

    return {
      genesisTreeSize: expectedGlobal.trustedLog.genesisAnchor.treeSize,
      logId: targetLogId,
      logKeyFingerprint: expectedGlobal.logKeyFingerprint,
      maxColludingFaults: expectedGlobal.trustedLog.maxColludingFaults,
      orgShardCount: shardEntries.length,
      requiredWitnesses: expectedGlobal.trustedLog.requiredWitnesses,
      tier: options.tier,
      witnessCount: expectedGlobal.trustedLog.witnesses.length,
    };
  } finally {
    zeroizeSigningSeeds(validated.signingSeeds);
  }
}
