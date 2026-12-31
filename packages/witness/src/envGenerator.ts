import { randomBytes } from "node:crypto";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  decodeCanonicalBase64ExactLength,
  deriveEd25519KeyPairFromSeed,
  formatC2spVkey,
  isValidC2spOrigin,
} from "@tearleads/api-shared/c2sp";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { parseWitnessWorkerConfig } from "./config";
import { readEnv, readProp } from "./record";

export type WitnessDeploymentTier = "prod" | "staging";
export type WitnessEnvOutputTarget = "all" | "witness-env" | "worker-env";

export interface GenerateWitnessEnvOptions {
  readonly domain: string;
  readonly generateLogSeeds?: boolean | undefined;
  readonly logId?: string | undefined;
  readonly maxColludingFaults?: number | undefined;
  readonly randomBytesFn?: ((length: number) => Uint8Array) | undefined;
  readonly requiredWitnesses?: number | undefined;
  readonly slotCount?: number | undefined;
  readonly tier: WitnessDeploymentTier;
}

export interface GeneratedWitnessEnvBundle {
  readonly activeLogId: string;
  readonly c2spLogVkey: string;
  readonly maxColludingFaults: number;
  readonly requiredWitnesses: number;
  readonly slotCount: number;
  readonly tier: WitnessDeploymentTier;
  readonly transparencyLogSigningConfigJson?: string | undefined;
  readonly transparencyWitnessConfigJson: string;
  readonly witnessAllowedLogsJson: string;
  readonly witnessHostname: string;
  readonly witnessSlotsJson: string;
}

const DOMAIN_REGEX =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u;
const SEED_BYTES = 32;
const MAX_SLOTS = 16;

export function witnessHostnameForTier(
  tier: WitnessDeploymentTier,
  domain: string,
): string {
  const normalized = domain.trim().toLowerCase();
  if (!DOMAIN_REGEX.test(normalized)) {
    throw new Error(`Invalid domain '${domain}'`);
  }
  return tier === "staging"
    ? `witness-staging.${normalized}`
    : `witness.${normalized}`;
}

function defaultLogIdForTier(
  tier: WitnessDeploymentTier,
  domain: string,
): string {
  return `transparency.${domain.trim().toLowerCase()}/v1/${tier}`;
}

function validateQuorumOptions(options: GenerateWitnessEnvOptions): {
  readonly maxColludingFaults: number;
  readonly requiredWitnesses: number;
  readonly slotCount: number;
} {
  const slotCount = options.slotCount ?? (options.tier === "prod" ? 4 : 1);
  const requiredWitnesses =
    options.requiredWitnesses ?? (options.tier === "prod" ? 3 : 1);
  const maxColludingFaults =
    options.maxColludingFaults ?? (options.tier === "prod" ? 1 : 0);

  if (
    !Number.isSafeInteger(slotCount) ||
    slotCount < 1 ||
    slotCount > MAX_SLOTS
  ) {
    throw new Error(`slotCount must be an integer between 1 and ${MAX_SLOTS}`);
  }
  if (
    !Number.isSafeInteger(requiredWitnesses) ||
    requiredWitnesses < 1 ||
    requiredWitnesses > slotCount
  ) {
    throw new Error("requiredWitnesses must satisfy 1 <= M <= N");
  }
  if (!Number.isSafeInteger(maxColludingFaults) || maxColludingFaults < 0) {
    throw new Error("maxColludingFaults must be a non-negative integer");
  }
  if (2 * requiredWitnesses - slotCount <= maxColludingFaults) {
    throw new Error(
      "Witness quorum violates intersection safety invariant (2M - N > f)",
    );
  }
  if (options.tier === "prod" && maxColludingFaults < 1) {
    throw new Error(
      "Production witness quorum must tolerate at least f = 1 colluding witness (e.g. 3-of-4 or 4-of-6)",
    );
  }
  return { maxColludingFaults, requiredWitnesses, slotCount };
}

function resolveExistingLogC2spSeed(
  env: NodeJS.ProcessEnv,
  logId: string,
): Uint8Array {
  const raw = readEnv(env, "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON");
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON is not set; pass --generate-log-seeds to create fresh log seeds",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("TRANSPARENCY_LOG_SIGNING_CONFIG_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("TRANSPARENCY_LOG_SIGNING_CONFIG_JSON must be an array");
  }
  for (const item of parsed) {
    if (!isPlainObject(item) || readProp(item, "logId") !== logId) {
      continue;
    }
    const rawSeed = readProp(item, "c2spEd25519SeedBase64");
    if (typeof rawSeed !== "string") {
      throw new Error(
        `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON entry for '${logId}' is missing c2spEd25519SeedBase64`,
      );
    }
    const seed = decodeCanonicalBase64ExactLength(rawSeed, SEED_BYTES);
    if (seed === null) {
      throw new Error(
        `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON entry for '${logId}' has invalid c2spEd25519SeedBase64`,
      );
    }
    return seed;
  }
  throw new Error(
    `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON has no entry for logId '${logId}'`,
  );
}

function resolveLogVkeyAndSigningJson(input: {
  readonly activeLogId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly generateLogSeeds: boolean;
  readonly nextRandom: (length: number) => Uint8Array;
}): {
  readonly c2spLogVkey: string;
  readonly transparencyLogSigningConfigJson?: string | undefined;
} {
  let transparencyLogSigningConfigJson: string | undefined;
  let logC2spSeed: Uint8Array;
  if (input.generateLogSeeds) {
    const mlDsaSeed = input.nextRandom(SEED_BYTES);
    logC2spSeed = input.nextRandom(SEED_BYTES);
    transparencyLogSigningConfigJson = JSON.stringify([
      {
        c2spEd25519SeedBase64: Buffer.from(logC2spSeed).toString("base64"),
        logId: input.activeLogId,
        mlDsa87SeedBase64: Buffer.from(mlDsaSeed).toString("base64"),
      },
    ]);
    mlDsaSeed.fill(0);
  } else {
    logC2spSeed = resolveExistingLogC2spSeed(input.env, input.activeLogId);
  }
  const { publicKey } = deriveEd25519KeyPairFromSeed(logC2spSeed);
  logC2spSeed.fill(0);
  const c2spLogVkey = formatC2spVkey(
    input.activeLogId,
    C2SP_ED25519_SIG_TYPE,
    publicKey,
  );
  return {
    c2spLogVkey,
    ...(transparencyLogSigningConfigJson === undefined
      ? {}
      : { transparencyLogSigningConfigJson }),
  };
}

function buildWitnessSlotConfigs(input: {
  readonly nextRandom: (length: number) => Uint8Array;
  readonly slotCount: number;
  readonly witnessHostname: string;
}) {
  const witnessSlots: {
    readonly ed25519SeedBase64: string;
    readonly slotId: string;
    readonly witnessId: string;
  }[] = [];
  const apiWitnessTargets: {
    readonly submissionUrl: string;
    readonly vkey: string;
  }[] = [];

  for (let index = 1; index <= input.slotCount; index += 1) {
    const slotId = `w${index}`;
    const witnessId = `${input.witnessHostname}/${slotId}`;
    const seed = input.nextRandom(SEED_BYTES);
    const { publicKey } = deriveEd25519KeyPairFromSeed(seed);
    const vkey = formatC2spVkey(
      witnessId,
      C2SP_COSIGNATURE_V1_SIG_TYPE,
      publicKey,
    );
    witnessSlots.push({
      ed25519SeedBase64: Buffer.from(seed).toString("base64"),
      slotId,
      witnessId,
    });
    seed.fill(0);
    apiWitnessTargets.push({
      submissionUrl: `https://${input.witnessHostname}/${slotId}`,
      vkey,
    });
  }
  return { apiWitnessTargets, witnessSlots };
}

/**
 * Generates paired `.secrets/<tier>/witness.env` and `.secrets/<tier>/worker.env`
 * values for the self-hosted Cloudflare C2SP witness Worker, validated against
 * both the witness config parser and Tearleads' quorum intersection rules.
 */
export function generateCloudflareWitnessEnv(
  options: GenerateWitnessEnvOptions,
  env: NodeJS.ProcessEnv = process.env,
): GeneratedWitnessEnvBundle {
  const witnessHostname = witnessHostnameForTier(options.tier, options.domain);
  const { maxColludingFaults, requiredWitnesses, slotCount } =
    validateQuorumOptions(options);
  const activeLogId =
    options.logId?.trim() ||
    readEnv(env, "TRANSPARENCY_ACTIVE_LOG_ID")?.trim() ||
    defaultLogIdForTier(options.tier, options.domain);
  if (!isValidC2spOrigin(activeLogId)) {
    throw new Error(`Invalid active logId '${activeLogId}'`);
  }

  const nextRandom =
    options.randomBytesFn ??
    ((len: number) => new Uint8Array(randomBytes(len)));
  const { c2spLogVkey, transparencyLogSigningConfigJson } =
    resolveLogVkeyAndSigningJson({
      activeLogId,
      env,
      generateLogSeeds: options.generateLogSeeds === true,
      nextRandom,
    });
  const { apiWitnessTargets, witnessSlots } = buildWitnessSlotConfigs({
    nextRandom,
    slotCount,
    witnessHostname,
  });

  const witnessSlotsJson = JSON.stringify(witnessSlots);
  const witnessAllowedLogsJson = JSON.stringify([
    { origin: activeLogId, vkey: c2spLogVkey },
  ]);
  const transparencyWitnessConfigJson = JSON.stringify([
    {
      logId: activeLogId,
      maxColludingFaults,
      requiredWitnesses,
      witnesses: apiWitnessTargets,
    },
  ]);

  parseWitnessWorkerConfig({
    WITNESS_ALLOWED_LOGS_JSON: witnessAllowedLogsJson,
    WITNESS_SLOTS_JSON: witnessSlotsJson,
  });

  return {
    activeLogId,
    c2spLogVkey,
    maxColludingFaults,
    requiredWitnesses,
    slotCount,
    tier: options.tier,
    ...(transparencyLogSigningConfigJson === undefined
      ? {}
      : { transparencyLogSigningConfigJson }),
    transparencyWitnessConfigJson,
    witnessAllowedLogsJson,
    witnessHostname,
    witnessSlotsJson,
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function formatGeneratedWitnessEnv(
  bundle: GeneratedWitnessEnvBundle,
  target: WitnessEnvOutputTarget,
): string {
  const witnessLines = [
    `# .secrets/${bundle.tier}/witness.env (${bundle.witnessHostname}, ${bundle.slotCount} slot(s))`,
    `# Public C2SP log vkey (shareable with external C2SP witnesses): ${bundle.c2spLogVkey}`,
    `export WITNESS_SLOTS_JSON=${shellSingleQuote(bundle.witnessSlotsJson)}`,
    `export WITNESS_ALLOWED_LOGS_JSON=${shellSingleQuote(bundle.witnessAllowedLogsJson)}`,
  ];

  const workerLines = [
    `# .secrets/${bundle.tier}/worker.env (${bundle.requiredWitnesses}-of-${bundle.slotCount}, f=${bundle.maxColludingFaults})`,
    `export TRANSPARENCY_ACTIVE_LOG_ID=${shellSingleQuote(bundle.activeLogId)}`,
  ];
  if (bundle.transparencyLogSigningConfigJson !== undefined) {
    workerLines.push(
      `export TRANSPARENCY_LOG_SIGNING_CONFIG_JSON=${shellSingleQuote(bundle.transparencyLogSigningConfigJson)}`,
    );
  }
  workerLines.push(
    `export TRANSPARENCY_WITNESS_CONFIG_JSON=${shellSingleQuote(bundle.transparencyWitnessConfigJson)}`,
  );

  if (target === "witness-env") {
    return `${witnessLines.join("\n")}\n`;
  }
  if (target === "worker-env") {
    return `${workerLines.join("\n")}\n`;
  }
  return `${witnessLines.join("\n")}\n\n${workerLines.join("\n")}\n`;
}
