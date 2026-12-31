import {
  C2SP_COSIGNATURE_V1_SIG_TYPE,
  C2SP_ED25519_SIG_TYPE,
  computeC2spKeyId,
  decodeCanonicalBase64ExactLength,
  deriveEd25519KeyPairFromSeed,
  formatC2spVkey,
  isValidC2spKeyName,
  isValidC2spOrigin,
  type ParsedC2spVkey,
  parseC2spVkey,
} from "@tearleads/api-shared/c2sp";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { readProp } from "./record";

const WITNESS_SLOTS_ENV_KEY = "WITNESS_SLOTS_JSON";
const WITNESS_ALLOWED_LOGS_ENV_KEY = "WITNESS_ALLOWED_LOGS_JSON";

const ED25519_SEED_BYTES = 32;
const MAX_WITNESS_SLOTS = 16;
const MAX_ALLOWED_LOGS = 64;
const SLOT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

export interface WitnessSlotConfig {
  readonly keyId: Uint8Array;
  readonly privateKey: ReturnType<
    typeof deriveEd25519KeyPairFromSeed
  >["privateKey"];
  readonly publicKey: Uint8Array;
  readonly publicKeyHex: string;
  readonly slotId: string;
  readonly vkey: string;
  readonly witnessId: string;
}

export interface WitnessAllowedLogConfig {
  readonly origin: string;
  readonly vkey: ParsedC2spVkey;
}

export interface WitnessWorkerConfig {
  readonly allowedLogsByOrigin: ReadonlyMap<string, WitnessAllowedLogConfig>;
  readonly slotsById: ReadonlyMap<string, WitnessSlotConfig>;
}

export interface WitnessEnvRecord {
  readonly WITNESS_ALLOWED_LOGS_JSON?: string | undefined;
  readonly WITNESS_SLOTS_JSON?: string | undefined;
}

function parseJsonArray(raw: string | undefined, envKey: string): unknown[] {
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(`${envKey} is required`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${envKey} must be valid JSON`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${envKey} must be a non-empty JSON array`);
  }
  return parsed;
}

function parseSlotEntry(entry: unknown, label: string): WitnessSlotConfig {
  if (!isPlainObject(entry)) {
    throw new Error(`${label} must be an object`);
  }
  const slotId = readProp(entry, "slotId");
  if (typeof slotId !== "string" || !SLOT_ID_REGEX.test(slotId)) {
    throw new Error(
      `${label}.slotId must match ${SLOT_ID_REGEX.source} (e.g. w1)`,
    );
  }
  const witnessId = readProp(entry, "witnessId");
  if (typeof witnessId !== "string" || !isValidC2spKeyName(witnessId)) {
    throw new Error(`${label}.witnessId must be a valid C2SP key name`);
  }
  const rawSeed = readProp(entry, "ed25519SeedBase64");
  if (typeof rawSeed !== "string") {
    throw new Error(`${label}.ed25519SeedBase64 is required`);
  }
  const seed = decodeCanonicalBase64ExactLength(rawSeed, ED25519_SEED_BYTES);
  if (seed === null) {
    throw new Error(
      `${label}.ed25519SeedBase64 must decode to 32 canonical bytes`,
    );
  }
  const { privateKey, publicKey } = deriveEd25519KeyPairFromSeed(seed);
  seed.fill(0);
  const keyId = computeC2spKeyId(
    witnessId,
    C2SP_COSIGNATURE_V1_SIG_TYPE,
    publicKey,
  );
  const vkey = formatC2spVkey(
    witnessId,
    C2SP_COSIGNATURE_V1_SIG_TYPE,
    publicKey,
  );
  return {
    keyId,
    privateKey,
    publicKey,
    publicKeyHex: Buffer.from(publicKey).toString("hex"),
    slotId,
    vkey,
    witnessId,
  };
}

function parseAllowedLogEntry(
  entry: unknown,
  label: string,
): WitnessAllowedLogConfig {
  if (!isPlainObject(entry)) {
    throw new Error(`${label} must be an object`);
  }
  const origin = readProp(entry, "origin");
  if (typeof origin !== "string" || !isValidC2spOrigin(origin)) {
    throw new Error(`${label}.origin must be a valid C2SP origin`);
  }
  const rawVkey = readProp(entry, "vkey");
  if (typeof rawVkey !== "string") {
    throw new Error(`${label}.vkey is required`);
  }
  const vkey = parseC2spVkey(rawVkey);
  if (vkey.sigType !== C2SP_ED25519_SIG_TYPE) {
    throw new Error(`${label}.vkey must use C2SP Ed25519 key type 0x01`);
  }
  if (vkey.keyName !== origin) {
    throw new Error(`${label}.vkey name must match origin '${origin}'`);
  }
  return { origin, vkey };
}

/**
 * Parses and cross-validates `WITNESS_SLOTS_JSON` and
 * `WITNESS_ALLOWED_LOGS_JSON`, enforcing unique slot IDs, witness IDs,
 * distinct Ed25519 public keys across slots, and distinctness from every
 * allowed log's Ed25519 verification key.
 */
export function parseWitnessWorkerConfig(
  env: WitnessEnvRecord,
): WitnessWorkerConfig {
  const rawSlots = parseJsonArray(
    env.WITNESS_SLOTS_JSON,
    WITNESS_SLOTS_ENV_KEY,
  );
  if (rawSlots.length > MAX_WITNESS_SLOTS) {
    throw new Error(
      `${WITNESS_SLOTS_ENV_KEY} exceeds maximum ${MAX_WITNESS_SLOTS} slots`,
    );
  }
  const slotsById = new Map<string, WitnessSlotConfig>();
  const seenWitnessIds = new Set<string>();
  const seenSlotKeysHex = new Set<string>();
  for (let index = 0; index < rawSlots.length; index += 1) {
    const slot = parseSlotEntry(
      rawSlots[index],
      `${WITNESS_SLOTS_ENV_KEY}[${index}]`,
    );
    if (slotsById.has(slot.slotId)) {
      throw new Error(
        `${WITNESS_SLOTS_ENV_KEY} has duplicate slotId '${slot.slotId}'`,
      );
    }
    if (seenWitnessIds.has(slot.witnessId)) {
      throw new Error(
        `${WITNESS_SLOTS_ENV_KEY} has duplicate witnessId '${slot.witnessId}'`,
      );
    }
    if (seenSlotKeysHex.has(slot.publicKeyHex)) {
      throw new Error(
        `${WITNESS_SLOTS_ENV_KEY} reuses an Ed25519 key across slots`,
      );
    }
    slotsById.set(slot.slotId, slot);
    seenWitnessIds.add(slot.witnessId);
    seenSlotKeysHex.add(slot.publicKeyHex);
  }

  const rawLogs = parseJsonArray(
    env.WITNESS_ALLOWED_LOGS_JSON,
    WITNESS_ALLOWED_LOGS_ENV_KEY,
  );
  if (rawLogs.length > MAX_ALLOWED_LOGS) {
    throw new Error(
      `${WITNESS_ALLOWED_LOGS_ENV_KEY} exceeds maximum ${MAX_ALLOWED_LOGS} logs`,
    );
  }
  const allowedLogsByOrigin = new Map<string, WitnessAllowedLogConfig>();
  for (let index = 0; index < rawLogs.length; index += 1) {
    const log = parseAllowedLogEntry(
      rawLogs[index],
      `${WITNESS_ALLOWED_LOGS_ENV_KEY}[${index}]`,
    );
    if (allowedLogsByOrigin.has(log.origin)) {
      throw new Error(
        `${WITNESS_ALLOWED_LOGS_ENV_KEY} has duplicate origin '${log.origin}'`,
      );
    }
    const logKeyHex = Buffer.from(log.vkey.publicKey).toString("hex");
    if (seenSlotKeysHex.has(logKeyHex)) {
      throw new Error(
        `Allowed log '${log.origin}' must not share a key with any witness slot`,
      );
    }
    allowedLogsByOrigin.set(log.origin, log);
  }

  return { allowedLogsByOrigin, slotsById };
}

function findMatchingLogSigningSeed(
  rawSigningJson: string,
  activeLogId: string,
): Uint8Array | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawSigningJson);
  } catch {
    throw new Error("TRANSPARENCY_LOG_SIGNING_CONFIG_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  for (const item of parsed) {
    if (!isPlainObject(item) || readProp(item, "logId") !== activeLogId) {
      continue;
    }
    const rawSeed = readProp(item, "c2spEd25519SeedBase64");
    if (typeof rawSeed !== "string") {
      return null;
    }
    return decodeCanonicalBase64ExactLength(rawSeed, ED25519_SEED_BYTES);
  }
  return null;
}

function resolveApiWitnessTargetKey(
  target: Record<string, unknown>,
): { readonly publicKeyHex: string; readonly witnessId: string } | null {
  const rawVkey = readProp(target, "vkey");
  if (typeof rawVkey === "string") {
    const parsedTarget = parseC2spVkey(rawVkey);
    return {
      publicKeyHex: Buffer.from(parsedTarget.publicKey).toString("hex"),
      witnessId: parsedTarget.keyName,
    };
  }
  const rawWitnessId = readProp(target, "witnessId");
  const rawPubKey = readProp(target, "ed25519PublicKeyBase64");
  if (typeof rawWitnessId === "string" && typeof rawPubKey === "string") {
    const decoded = decodeCanonicalBase64ExactLength(rawPubKey, 32);
    if (decoded === null) {
      throw new Error(
        `TRANSPARENCY_WITNESS_CONFIG_JSON ed25519PublicKeyBase64 for '${rawWitnessId}' must decode to 32 canonical bytes`,
      );
    }
    return {
      publicKeyHex: Buffer.from(decoded).toString("hex"),
      witnessId: rawWitnessId,
    };
  }
  return null;
}

function hostFromWitnessId(witnessId: string): string | null {
  const slashIndex = witnessId.indexOf("/");
  const host = (slashIndex === -1 ? witnessId : witnessId.slice(0, slashIndex))
    .trim()
    .toLowerCase();
  return host.length > 0 ? host : null;
}

function hostFromSubmissionUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function assertSubmissionUrlMatchesSlot(
  rawSubmissionUrl: unknown,
  localSlot: WitnessSlotConfig,
): void {
  if (typeof rawSubmissionUrl !== "string") {
    return;
  }
  const localHost = hostFromWitnessId(localSlot.witnessId);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawSubmissionUrl);
  } catch {
    throw new Error(
      `TRANSPARENCY_WITNESS_CONFIG_JSON submissionUrl for '${localSlot.witnessId}' is not a valid URL`,
    );
  }
  const normalizedPath = parsedUrl.pathname.replace(/\/+$/u, "");
  const expectedPath = `/${localSlot.slotId}`;
  if (
    (localHost !== null && parsedUrl.hostname.toLowerCase() !== localHost) ||
    normalizedPath !== expectedPath
  ) {
    throw new Error(
      `TRANSPARENCY_WITNESS_CONFIG_JSON submissionUrl '${rawSubmissionUrl}' for '${localSlot.witnessId}' must match 'https://${localHost ?? parsedUrl.hostname}${expectedPath}'`,
    );
  }
}

function assertWitnessTargetMatchesLocalSlot(
  target: unknown,
  slotByWitnessId: ReadonlyMap<string, WitnessSlotConfig>,
  localHosts: ReadonlySet<string>,
): void {
  if (!isPlainObject(target)) {
    return;
  }
  const resolved = resolveApiWitnessTargetKey(target);
  if (resolved === null) {
    return;
  }
  const localSlot = slotByWitnessId.get(resolved.witnessId);
  if (localSlot === undefined) {
    const idHost = hostFromWitnessId(resolved.witnessId);
    const urlHost = hostFromSubmissionUrl(readProp(target, "submissionUrl"));
    const matchedHost =
      (idHost !== null && localHosts.has(idHost) ? idHost : null) ??
      (urlHost !== null && localHosts.has(urlHost) ? urlHost : null);
    if (matchedHost !== null) {
      throw new Error(
        `TRANSPARENCY_WITNESS_CONFIG_JSON target '${resolved.witnessId}' points to self-hosted witness host '${matchedHost}' but is missing from WITNESS_SLOTS_JSON`,
      );
    }
    return;
  }
  if (resolved.publicKeyHex !== localSlot.publicKeyHex) {
    throw new Error(
      `TRANSPARENCY_WITNESS_CONFIG_JSON key for '${localSlot.witnessId}' does not match WITNESS_SLOTS_JSON slot '${localSlot.slotId}'`,
    );
  }
  assertSubmissionUrlMatchesSlot(readProp(target, "submissionUrl"), localSlot);
}

function verifyApiWitnessKeysMatchSlots(
  config: WitnessWorkerConfig,
  rawApiWitnessJson: string,
  activeLogId: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawApiWitnessJson);
  } catch {
    throw new Error("TRANSPARENCY_WITNESS_CONFIG_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed)) {
    return;
  }
  const slotByWitnessId = new Map(
    [...config.slotsById.values()].map((slot) => [slot.witnessId, slot]),
  );
  const localHosts = new Set<string>();
  for (const slot of config.slotsById.values()) {
    const host = hostFromWitnessId(slot.witnessId);
    if (host !== null) {
      localHosts.add(host);
    }
  }
  for (const policy of parsed) {
    if (!isPlainObject(policy) || readProp(policy, "logId") !== activeLogId) {
      continue;
    }
    const witnesses = readProp(policy, "witnesses");
    if (!Array.isArray(witnesses)) {
      continue;
    }
    for (const target of witnesses) {
      assertWitnessTargetMatchesLocalSlot(target, slotByWitnessId, localHosts);
    }
  }
}

/**
 * Cross-validates a parsed witness Worker config against API transparency env
 * vars when present, catching `logId` or key drift between `witness.env` and
 * `worker.env` before deployment or greenfield reset.
 */
export function validateWitnessAgainstApiTransparencyEnv(
  config: WitnessWorkerConfig,
  apiEnv: {
    readonly TRANSPARENCY_ACTIVE_LOG_ID?: string | undefined;
    readonly TRANSPARENCY_LOG_SIGNING_CONFIG_JSON?: string | undefined;
    readonly TRANSPARENCY_WITNESS_CONFIG_JSON?: string | undefined;
  },
): void {
  const activeLogId = apiEnv.TRANSPARENCY_ACTIVE_LOG_ID?.trim();
  if (!activeLogId) {
    return;
  }
  const allowedLog = config.allowedLogsByOrigin.get(activeLogId);
  if (allowedLog === undefined) {
    throw new Error(
      `WITNESS_ALLOWED_LOGS_JSON is missing active TRANSPARENCY_ACTIVE_LOG_ID '${activeLogId}'; update witness.env before deploying or resetting`,
    );
  }
  const rawSigning = apiEnv.TRANSPARENCY_LOG_SIGNING_CONFIG_JSON?.trim();
  if (rawSigning) {
    const seed = findMatchingLogSigningSeed(rawSigning, activeLogId);
    if (seed !== null) {
      const { publicKey } = deriveEd25519KeyPairFromSeed(seed);
      seed.fill(0);
      const expectedHex = Buffer.from(publicKey).toString("hex");
      const allowedHex = Buffer.from(allowedLog.vkey.publicKey).toString("hex");
      if (expectedHex !== allowedHex) {
        throw new Error(
          `WITNESS_ALLOWED_LOGS_JSON vkey for '${activeLogId}' does not match TRANSPARENCY_LOG_SIGNING_CONFIG_JSON`,
        );
      }
    }
  }
  const rawApiWitness = apiEnv.TRANSPARENCY_WITNESS_CONFIG_JSON?.trim();
  if (rawApiWitness) {
    verifyApiWitnessKeysMatchSlots(config, rawApiWitness, activeLogId);
  }
}
