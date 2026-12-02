import type { ApiClient } from "@tearleads/api-client";
import {
  assertUserDeviceChainExtendsCheckpoint,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  type EncapsulationKeyPair,
  generateUserDeviceKeys,
  recoverUserKeyEpochSecrets,
  type SigningKeyPair,
  type UserDeviceChainProgress,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
  verifyUserDeviceHeadArtifacts,
} from "@tearleads/crypto";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import {
  loadUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  type UserDeviceEnrollment,
} from "../../data/trustedUserIdentity";

/**
 * Enrolls this install in the signed-in user's device chain (#3503).
 *
 * Each install has its own random device keys, kept only in its local
 * database. Enrollment makes the chain name them: it writes the chain's
 * genesis for a user who has none, adds this install to an existing chain, or,
 * for an install the chain already names, verifies the chain and unwraps the
 * key epochs. The root identity signs the first two; it is in memory at login
 * today, and a later stage of #3503 replaces that with pairing.
 *
 * Nothing consults the chain yet, so a failed enrollment costs nothing but the
 * next login's retry. An install the chain has removed is not enrolled again:
 * that would undo a revocation.
 */
type DeviceEnrollmentApi = Pick<
  ApiClient,
  | "commitUserDeviceStateResult"
  | "getUserDeviceChainResult"
  | "getUserDeviceKeysResult"
>;

export interface DeviceEnrollmentInput {
  readonly api: DeviceEnrollmentApi;
  readonly execSql: ExecSql;
  readonly identityTrustDomain: string;
  readonly userId: string;
  readonly rootSigningKeyPair: SigningKeyPair;
  readonly rootRecoveryKeyPair: EncapsulationKeyPair;
  /** False once the sign-in this enrollment belongs to has ended. */
  readonly isCurrent: () => boolean;
}

export type DeviceEnrollmentOutcome =
  | { readonly status: "enrolled"; readonly deviceId: string }
  | { readonly status: "removed"; readonly deviceId: string }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable"; readonly reason: string };

/** Commits lost to another install are re-read and retried this many times. */
const MAX_ATTEMPTS = 3;
const SUPERSEDED = { status: "superseded" } as const;

class Unavailable extends Error {}

async function readChain(
  input: DeviceEnrollmentInput,
  identity: UserRootIdentity,
): Promise<UserDeviceChainProgress | null> {
  const links: UserDeviceStateLink[] = [];
  for (;;) {
    const page = await input.api.getUserDeviceChainResult(
      input.userId,
      links.at(-1)?.state.version ?? 0,
    );
    if (!page.ok) throw new Unavailable(page.message);
    links.push(...page.data.links);
    const { head } = page.data;
    if (!head || page.data.links.length === 0) break;
    if ((links.at(-1)?.state.version ?? 0) >= head.version) break;
  }
  if (links.length === 0) return null;
  const verified = await verifyUserDeviceChain({ identity, links });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

/** The head with its envelopes and keyring, verified as one bundle. */
async function readVerifiedHead(
  input: DeviceEnrollmentInput,
  progress: UserDeviceChainProgress,
) {
  const keys = await input.api.getUserDeviceKeysResult();
  if (!keys.ok) throw new Unavailable(keys.message);
  // The chain moved between the two reads: read it again.
  if (keys.data.head.stateHash !== progress.stateHashes.at(-1)) return null;
  const verified = await verifyUserDeviceHeadArtifacts({
    progress,
    keyEnvelopes: keys.data.keyEnvelopes,
    sealedUserKeyring: keys.data.sealedUserKeyring,
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

async function commit(
  input: DeviceEnrollmentInput,
  bundle: UserDeviceStateBundle,
): Promise<"committed" | "conflict"> {
  const result = await input.api.commitUserDeviceStateResult(bundle);
  if (result.ok) return "committed";
  if (result.status === 409) return "conflict";
  throw new Unavailable(result.message);
}

async function attempt(
  input: DeviceEnrollmentInput,
  identity: UserRootIdentity,
  stored: UserDeviceEnrollment | null,
): Promise<UserDeviceEnrollment | DeviceEnrollmentOutcome | "retry"> {
  const progress = await readChain(input, identity);
  const rootSigner = {
    kind: "root",
    signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
  } as const;
  const authoring = {
    identity,
    removeDeviceIds: [],
    signer: rootSigner,
    signedAt: new Date().toISOString(),
  };
  if (!progress) {
    // A chain this install has a checkpoint for cannot have vanished.
    if (stored) {
      throw new Error("The server no longer serves this user's device chain");
    }
    const device = generateUserDeviceKeys();
    const keyEpochSecrets = [createUserKeyEpochSecret()];
    const authored = await authorUserDeviceState({
      ...authoring,
      progress: null,
      addDevices: [{ ...deviceKeys(device), label: null }],
      keyEpochSecrets,
    });
    if ((await commit(input, authored.bundle)) === "conflict") return "retry";
    return {
      ...device,
      keyEpochSecrets,
      checkpoint: userDeviceStateCheckpoint(authored.progress),
    };
  }
  assertUserDeviceChainExtendsCheckpoint(progress, stored?.checkpoint ?? null);
  const head = await readVerifiedHead(input, progress);
  if (!head) return "retry";
  if (stored) {
    const active = progress.head.devices.some(
      (device) => device.deviceId === stored.deviceId,
    );
    if (!active) return { status: "removed", deviceId: stored.deviceId };
    return {
      ...stored,
      keyEpochSecrets: await recoverUserKeyEpochSecrets({
        verified: head,
        deviceId: stored.deviceId,
        secretKey: stored.encapsulationKeyPair.secretKey,
      }),
      checkpoint: userDeviceStateCheckpoint(progress),
    };
  }
  // A new install of a user who already has a chain: the root identity reads
  // the key epochs through its recovery key and adds this install's keys.
  const keyEpochSecrets = await recoverUserKeyEpochSecrets({
    verified: head,
    deviceId: null,
    secretKey: input.rootRecoveryKeyPair.secretKey,
  });
  const device = generateUserDeviceKeys();
  const authored = await authorUserDeviceState({
    ...authoring,
    progress,
    addDevices: [{ ...deviceKeys(device), label: null }],
    keyEpochSecrets,
  });
  if ((await commit(input, authored.bundle)) === "conflict") return "retry";
  return {
    ...device,
    keyEpochSecrets,
    checkpoint: userDeviceStateCheckpoint(authored.progress),
  };
}

function deviceKeys(device: ReturnType<typeof generateUserDeviceKeys>) {
  return {
    deviceId: device.deviceId,
    signingPublicKey: device.signingKeyPair.signingPublicKey,
    encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
  };
}

/**
 * Runs enrollment for one sign-in. It throws only for a chain that fails
 * verification, which the caller reports; an unreachable server or a sign-in
 * that ended is an outcome, not an error.
 */
export async function enrollUserDevice(
  input: DeviceEnrollmentInput,
): Promise<DeviceEnrollmentOutcome> {
  const scope = {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
  const identity: UserRootIdentity = {
    userId: input.userId,
    rootSigningPublicKey: input.rootSigningKeyPair.signingPublicKey,
    rootRecoveryPublicKey: input.rootRecoveryKeyPair.publicKey,
  };
  try {
    const stored = await loadUserDeviceEnrollment(input.execSql, scope);
    for (let tries = 0; tries < MAX_ATTEMPTS; tries += 1) {
      if (!input.isCurrent()) return SUPERSEDED;
      const result = await attempt(input, identity, stored);
      if (result === "retry") continue;
      if ("status" in result) return result;
      if (!input.isCurrent()) return SUPERSEDED;
      await saveUserDeviceEnrollment(input.execSql, scope, result, () => {
        if (!input.isCurrent()) throw new Unavailable("sign-in ended");
      });
      return { status: "enrolled", deviceId: result.deviceId };
    }
    return { status: "unavailable", reason: "the chain kept changing" };
  } catch (error) {
    if (!input.isCurrent()) return SUPERSEDED;
    if (error instanceof Unavailable) {
      return { status: "unavailable", reason: error.message };
    }
    throw error;
  }
}
