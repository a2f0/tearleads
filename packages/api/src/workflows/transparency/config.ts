import { generateSigningKeyPair } from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { MAX_TRANSPARENCY_WITNESS_COSIGNATURES } from "@tearleads/validators/response";
import { readApiTransparencyLogId } from "../../apiTransparencyLogId";
import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  decodeCanonicalBase64ExactLength,
  deriveC2spLogVkeyFromSeed,
  isValidC2spKeyName,
  isValidC2spOrigin,
  parseC2spVkey,
} from "./c2spNote";

const TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY =
  "TRANSPARENCY_LOG_SIGNING_CONFIG_JSON";
const TRANSPARENCY_WITNESS_CONFIG_ENV_KEY = "TRANSPARENCY_WITNESS_CONFIG_JSON";

const ML_DSA87_SEED_BYTES = 32;
const ED25519_SEED_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const DEFAULT_WITNESS_REQUEST_TIMEOUT_MS = 10_000;
const MAX_WITNESS_REQUEST_TIMEOUT_MS = 30_000;

export interface TransparencyLogSigningKeyConfig {
  readonly c2spEd25519Seed?: Uint8Array | undefined;
  readonly logId: string;
  readonly mlDsa87PublicKey: Uint8Array;
  readonly mlDsa87SecretKey: Uint8Array;
}

export interface TransparencyWitnessTargetConfig {
  readonly ed25519PublicKey: Uint8Array;
  readonly submissionUrl: string;
  readonly witnessId: string;
}

export interface TransparencyLogWitnessPolicyConfig {
  readonly logId: string;
  readonly maxColludingFaults: number;
  readonly requestTimeoutMs: number;
  readonly requiredWitnesses: number;
  readonly witnesses: readonly TransparencyWitnessTargetConfig[];
}

function readProp(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function normalizeWitnessSubmissionUrl(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`${label} must be a non-empty URL string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
  ) {
    throw new Error(
      `${label} must use https:// (http:// is permitted only for loopback hosts)`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${label} must not embed credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${label} must not include query parameters or fragments`);
  }
  return parsed.toString().replace(/\/+$/u, "");
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function validateWitnessTargetEntry(input: {
  readonly c2spLogPublicKey?: Uint8Array | undefined;
  readonly logId: string;
  readonly seenIds: Set<string>;
  readonly seenKeysHex: Set<string>;
  readonly witness: TransparencyWitnessTargetConfig;
}): void {
  const { witness, logId } = input;
  if (!isValidC2spKeyName(witness.witnessId)) {
    throw new Error(
      `Transparency witness ID for ${logId} is not a valid C2SP key name`,
    );
  }
  if (input.seenIds.has(witness.witnessId)) {
    throw new Error(
      `Duplicate transparency witnessId '${witness.witnessId}' for ${logId}`,
    );
  }
  input.seenIds.add(witness.witnessId);

  if (witness.ed25519PublicKey.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error(
      `Witness '${witness.witnessId}' Ed25519 public key must be 32 bytes`,
    );
  }
  const keyHex = Buffer.from(witness.ed25519PublicKey).toString("hex");
  if (input.seenKeysHex.has(keyHex)) {
    throw new Error(
      `Transparency witness public key is reused across witnessIds for ${logId}`,
    );
  }
  input.seenKeysHex.add(keyHex);

  if (
    input.c2spLogPublicKey !== undefined &&
    bytesEqual(witness.ed25519PublicKey, input.c2spLogPublicKey)
  ) {
    throw new Error(
      `Witness '${witness.witnessId}' must not reuse the log's C2SP Ed25519 key`,
    );
  }
  normalizeWitnessSubmissionUrl(
    witness.submissionUrl,
    `witness '${witness.witnessId}' submissionUrl`,
  );
}

/**
 * Enforces the ADR quorum intersection invariant `2M - N > f` (`1 <= M <= N <= 64`),
 * unique witness IDs and public keys, and distinctness from the log's own C2SP
 * Ed25519 public key.
 */
export function validateTransparencyWitnessPolicy(
  policy: TransparencyLogWitnessPolicyConfig,
  c2spLogPublicKey?: Uint8Array,
): void {
  if (!isValidC2spOrigin(policy.logId)) {
    throw new Error("Transparency witness policy logId is invalid");
  }
  const total = policy.witnesses.length;
  const required = policy.requiredWitnesses;
  const faults = policy.maxColludingFaults;
  const boundsValid =
    Number.isSafeInteger(required) &&
    Number.isSafeInteger(faults) &&
    faults >= 0 &&
    required >= 1 &&
    required <= total &&
    total <= MAX_TRANSPARENCY_WITNESS_COSIGNATURES;
  if (!boundsValid) {
    throw new Error(
      `Transparency witness policy for ${policy.logId} must satisfy 1 <= M <= N <= ${MAX_TRANSPARENCY_WITNESS_COSIGNATURES} and f >= 0`,
    );
  }
  if (2 * required - total <= faults) {
    throw new Error(
      `Transparency witness policy for ${policy.logId} violates quorum intersection safety (2M - N > f)`,
    );
  }
  if (
    !Number.isSafeInteger(policy.requestTimeoutMs) ||
    policy.requestTimeoutMs < 100 ||
    policy.requestTimeoutMs > MAX_WITNESS_REQUEST_TIMEOUT_MS
  ) {
    throw new Error(
      `Transparency witness policy requestTimeoutMs for ${policy.logId} is out of bounds`,
    );
  }

  const seenIds = new Set<string>();
  const seenKeysHex = new Set<string>();
  for (const witness of policy.witnesses) {
    validateWitnessTargetEntry({
      c2spLogPublicKey,
      logId: policy.logId,
      seenIds,
      seenKeysHex,
      witness,
    });
  }
}

function parseJsonArrayEnv(
  rawJson: string | undefined,
  envKey: string,
  description: string,
): readonly unknown[] {
  if (rawJson === undefined || rawJson.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error(`${envKey} must be valid JSON`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${envKey} must be a JSON array of ${description}`);
  }
  return parsed;
}

function decodeRequiredFixedBase64(
  record: Record<string, unknown>,
  field: string,
  expectedBytes: number,
  label: string,
): Uint8Array {
  const raw = readProp(record, field);
  if (typeof raw !== "string") {
    throw new Error(`${label}.${field} is required`);
  }
  const decoded = decodeCanonicalBase64ExactLength(raw, expectedBytes);
  if (decoded === null) {
    throw new Error(`${label}.${field} must decode to ${expectedBytes} bytes`);
  }
  return decoded;
}

function decodeOptionalSeedBase64(
  record: Record<string, unknown>,
  label: string,
): Uint8Array | undefined {
  const raw = readProp(record, "c2spEd25519SeedBase64");
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new Error(`${label}.c2spEd25519SeedBase64 must be a base64 string`);
  }
  const decoded = decodeCanonicalBase64ExactLength(raw, ED25519_SEED_BYTES);
  if (decoded === null) {
    throw new Error(
      `${label}.c2spEd25519SeedBase64 must decode to ${ED25519_SEED_BYTES} bytes`,
    );
  }
  return decoded;
}

function parseLogConfigEntryHeader(
  entry: unknown,
  label: string,
): { readonly logId: string; readonly record: Record<string, unknown> } {
  if (!isPlainObject(entry)) {
    throw new Error(`${label} must be an object`);
  }
  const logId = readProp(entry, "logId");
  if (typeof logId !== "string" || !isValidC2spOrigin(logId)) {
    throw new Error(`${label}.logId is invalid`);
  }
  return { logId, record: entry };
}

function parseSigningConfigEntry(
  entry: unknown,
  label: string,
): TransparencyLogSigningKeyConfig {
  const { logId, record } = parseLogConfigEntryHeader(entry, label);
  // Store the compact 32-byte ML-DSA-87 seed in Worker secrets (well under
  // Cloudflare's 5 KB per-secret limit) and derive the FIPS 204 key pair.
  const mlDsa87Seed = decodeRequiredFixedBase64(
    record,
    "mlDsa87SeedBase64",
    ML_DSA87_SEED_BYTES,
    label,
  );
  const { signingPrivateKey, signingPublicKey } =
    generateSigningKeyPair(mlDsa87Seed);
  const c2spEd25519Seed = decodeOptionalSeedBase64(record, label);
  return {
    ...(c2spEd25519Seed === undefined ? {} : { c2spEd25519Seed }),
    logId,
    mlDsa87PublicKey: signingPublicKey,
    mlDsa87SecretKey: signingPrivateKey,
  };
}

function parseIndexedLogConfigMap<T extends { readonly logId: string }>(
  rawJson: string | undefined,
  envKey: string,
  description: string,
  parseEntry: (entry: unknown, label: string) => T,
): ReadonlyMap<string, T> {
  const entries = parseJsonArrayEnv(rawJson, envKey, description);
  const result = new Map<string, T>();
  for (let index = 0; index < entries.length; index += 1) {
    const item = parseEntry(entries[index], `${envKey}[${index}]`);
    if (result.has(item.logId)) {
      throw new Error(`${envKey} has duplicate logId '${item.logId}'`);
    }
    result.set(item.logId, item);
  }
  return result;
}

/**
 * Parses `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON` into a `Map<logId, config>`.
 * Never echoes secret seed material in thrown error messages.
 */
export function parseTransparencySigningConfigJson(
  rawJson: string | undefined,
): ReadonlyMap<string, TransparencyLogSigningKeyConfig> {
  return parseIndexedLogConfigMap(
    rawJson,
    TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY,
    "per-log signing entries",
    parseSigningConfigEntry,
  );
}

function parseWitnessTarget(
  raw: unknown,
  label: string,
): TransparencyWitnessTargetConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const submissionUrl = normalizeWitnessSubmissionUrl(
    readProp(raw, "submissionUrl"),
    `${label}.submissionUrl`,
  );
  const rawVkey = readProp(raw, "vkey");
  const rawWitnessId = readProp(raw, "witnessId");
  if (typeof rawVkey === "string") {
    const parsedVkey = parseC2spVkey(rawVkey);
    if (parsedVkey.sigType !== C2SP_COSIGNATURE_V1_SIG_TYPE) {
      throw new Error(
        `${label}.vkey must use C2SP cosignature/v1 key type 0x04`,
      );
    }
    if (rawWitnessId !== undefined && rawWitnessId !== parsedVkey.keyName) {
      throw new Error(`${label}.witnessId does not match vkey name`);
    }
    return {
      ed25519PublicKey: parsedVkey.publicKey,
      submissionUrl,
      witnessId: parsedVkey.keyName,
    };
  }
  if (typeof rawWitnessId !== "string" || !isValidC2spKeyName(rawWitnessId)) {
    throw new Error(`${label}.witnessId is invalid`);
  }
  const ed25519PublicKey = decodeRequiredFixedBase64(
    raw,
    "ed25519PublicKeyBase64",
    ED25519_PUBLIC_KEY_BYTES,
    label,
  );
  return { ed25519PublicKey, submissionUrl, witnessId: rawWitnessId };
}

function parseWitnessPolicyEntry(
  entry: unknown,
  label: string,
): TransparencyLogWitnessPolicyConfig {
  const { logId, record } = parseLogConfigEntryHeader(entry, label);
  const rawWitnesses = readProp(record, "witnesses");
  if (!Array.isArray(rawWitnesses)) {
    throw new Error(`${label}.witnesses must be an array`);
  }
  const witnesses = rawWitnesses.map((item, wIndex) =>
    parseWitnessTarget(item, `${label}.witnesses[${wIndex}]`),
  );
  const rawRequired = readProp(record, "requiredWitnesses");
  const rawFaults = readProp(record, "maxColludingFaults");
  if (typeof rawFaults !== "number") {
    throw new Error(
      `${label}.maxColludingFaults must be a non-negative integer`,
    );
  }
  const rawTimeout = readProp(record, "requestTimeoutMs");
  const policy: TransparencyLogWitnessPolicyConfig = {
    logId,
    maxColludingFaults: rawFaults,
    requestTimeoutMs:
      rawTimeout === undefined
        ? DEFAULT_WITNESS_REQUEST_TIMEOUT_MS
        : typeof rawTimeout === "number"
          ? rawTimeout
          : -1,
    requiredWitnesses: typeof rawRequired === "number" ? rawRequired : -1,
    witnesses,
  };
  validateTransparencyWitnessPolicy(policy);
  return policy;
}

/**
 * Parses `TRANSPARENCY_WITNESS_CONFIG_JSON` into a `Map<logId, policy>` and
 * validates quorum intersection (`2M - N > f`) and key uniqueness up front.
 */
export function parseTransparencyWitnessConfigJson(
  rawJson: string | undefined,
): ReadonlyMap<string, TransparencyLogWitnessPolicyConfig> {
  return parseIndexedLogConfigMap(
    rawJson,
    TRANSPARENCY_WITNESS_CONFIG_ENV_KEY,
    "per-log witness policies",
    parseWitnessPolicyEntry,
  );
}

export function readTransparencySigningConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, TransparencyLogSigningKeyConfig> {
  return parseTransparencySigningConfigJson(
    env[TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY],
  );
}

export function readTransparencyWitnessConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, TransparencyLogWitnessPolicyConfig> {
  return parseTransparencyWitnessConfigJson(
    env[TRANSPARENCY_WITNESS_CONFIG_ENV_KEY],
  );
}

/**
 * Parses and cross-validates `TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
 * `TRANSPARENCY_WITNESS_CONFIG_JSON`, and `TRANSPARENCY_ACTIVE_LOG_ID` before
 * migrations or log provisioning run.
 */
export function validateTransparencyEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly activeLogId: string | null;
  readonly signingConfigs: ReadonlyMap<string, TransparencyLogSigningKeyConfig>;
  readonly witnessConfigs: ReadonlyMap<
    string,
    TransparencyLogWitnessPolicyConfig
  >;
} {
  const signingConfigs = readTransparencySigningConfigFromEnv(env);
  const witnessConfigs = readTransparencyWitnessConfigFromEnv(env);
  const activeLogId = readApiTransparencyLogId(env);
  if (activeLogId !== null && !signingConfigs.has(activeLogId)) {
    throw new Error(
      `TRANSPARENCY_ACTIVE_LOG_ID (${activeLogId}) has no matching entry in ${TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY}`,
    );
  }
  for (const [logId, policy] of witnessConfigs) {
    const signing = signingConfigs.get(logId);
    if (!signing) {
      throw new Error(
        `Transparency witness policy for '${logId}' has no matching entry in ${TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY}`,
      );
    }
    if (signing.c2spEd25519Seed === undefined) {
      throw new Error(
        `Transparency log '${logId}' configures witnesses but is missing c2spEd25519SeedBase64 in ${TRANSPARENCY_LOG_SIGNING_CONFIG_ENV_KEY}`,
      );
    }
    const { publicKey } = deriveC2spLogVkeyFromSeed(
      logId,
      signing.c2spEd25519Seed,
    );
    validateTransparencyWitnessPolicy(policy, publicKey);
  }
  return { activeLogId, signingConfigs, witnessConfigs };
}
