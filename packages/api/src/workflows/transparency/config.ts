import { generateSigningKeyPair } from "@tearleads/crypto";
import {
  parseTransparencySigningSeedsJson,
  parseTransparencyWitnessConfigJson,
  readTransparencyWitnessConfigFromEnv,
  TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY,
  type TransparencyLogWitnessPolicyConfig,
  type TransparencyWitnessTargetConfig,
  validateTransparencyEnvConfig,
  validateTransparencyWitnessPolicy,
} from "./configValidation";

export {
  parseTransparencyWitnessConfigJson,
  readTransparencyWitnessConfigFromEnv,
  type TransparencyLogWitnessPolicyConfig,
  type TransparencyWitnessTargetConfig,
  validateTransparencyEnvConfig,
  validateTransparencyWitnessPolicy,
};

export interface TransparencyLogSigningKeyConfig {
  readonly c2spEd25519Seed?: Uint8Array | undefined;
  readonly logId: string;
  readonly mlDsa87PublicKey: Uint8Array;
  readonly mlDsa87SecretKey: Uint8Array;
}

/**
 * Parses `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` into a `Map<logId, config>`
 * with FIPS 204 ML-DSA-87 key pairs derived from compact 32-byte seeds.
 * Never echoes secret seed material in thrown error messages.
 */
export function parseTransparencySigningConfigJson(
  rawJson: string | undefined,
): ReadonlyMap<string, TransparencyLogSigningKeyConfig> {
  const seeds = parseTransparencySigningSeedsJson(rawJson);
  const result = new Map<string, TransparencyLogSigningKeyConfig>();
  for (const [logId, entry] of seeds) {
    // Store the compact 32-byte ML-DSA-87 seed in Worker secrets (well under
    // Cloudflare's 5 KB per-secret limit) and derive the FIPS 204 key pair.
    const { signingPrivateKey, signingPublicKey } = generateSigningKeyPair(
      entry.mlDsa87Seed,
    );
    result.set(logId, {
      ...(entry.c2spEd25519Seed === undefined
        ? {}
        : { c2spEd25519Seed: entry.c2spEd25519Seed }),
      logId,
      mlDsa87PublicKey: signingPublicKey,
      mlDsa87SecretKey: signingPrivateKey,
    });
  }
  return result;
}

let cachedSigningConfigRaw: string | undefined;
let cachedSigningConfigMap:
  | ReadonlyMap<string, TransparencyLogSigningKeyConfig>
  | undefined;

export function readTransparencySigningConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, TransparencyLogSigningKeyConfig> {
  const raw = env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY];
  if (
    env === process.env &&
    cachedSigningConfigMap !== undefined &&
    raw === cachedSigningConfigRaw
  ) {
    return cachedSigningConfigMap;
  }
  const parsed = parseTransparencySigningConfigJson(raw);
  if (env === process.env) {
    cachedSigningConfigRaw = raw;
    cachedSigningConfigMap = parsed;
  }
  return parsed;
}
