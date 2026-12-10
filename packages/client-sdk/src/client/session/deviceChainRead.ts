import type { ApiClient } from "@tearleads/api-client";
import {
  deviceSignerName,
  KeyingVerificationError,
  recoverUserKeyEpochSecrets,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  type UserRootIdentity,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
  verifyUserDeviceHeadArtifacts,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import {
  type LocalUserIdentityCandidate,
  loadUserDeviceEnrollment,
  mayReplaceUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import type { Identity, IdentitySnapshot } from "../identity";
import type { Database } from "../runtime/database";
import type { DevicePairingSessionCommitter } from "./devicePairingTypes";
import type { DeviceEncryptionKeyScope } from "./installDeviceState";

/** A chain is at most 8192 states, served 64 to a page. */
const MAX_CHAIN_PAGES = 256;

export class Unavailable extends Error {}

export interface DeviceChainReadInput {
  readonly api: Pick<
    ApiClient,
    "getUserDeviceChainResult" | "getUserDeviceKeysResult"
  >;
  readonly isCurrent: () => boolean;
  readonly request: {
    readonly reportErrors: false;
    readonly signal: AbortSignal;
  };
  readonly userId: string;
}

/**
 * Appends one served page and reports whether the chain has reached its
 * head. A page must continue exactly where the last one stopped.
 */
function appendPage(
  links: UserDeviceStateLink[],
  page: {
    readonly head: { readonly version: number } | null;
    readonly links: readonly UserDeviceStateLink[];
  },
): boolean {
  if (!page.head) {
    if (links.length > 0 || page.links.length > 0) {
      throw new Unavailable("the served device chain has links and no head");
    }
    return true;
  }
  page.links.forEach((link, index) => {
    if (link.state.version !== links.length + index + 1) {
      throw new Unavailable("the served device chain page is out of order");
    }
  });
  links.push(...page.links);
  if (links.length >= page.head.version) return true;
  if (page.links.length === 0) {
    throw new Unavailable("the served device chain does not reach its head");
  }
  return false;
}

/**
 * Reads the whole chain and verifies it. The read is bounded, so a server
 * cannot keep a sign-in reading.
 */
export async function readChain(
  input: DeviceChainReadInput,
  identity: UserRootIdentity,
): Promise<UserDeviceChainProgress | null> {
  const links: UserDeviceStateLink[] = [];
  for (let pages = 0; ; pages += 1) {
    if (pages >= MAX_CHAIN_PAGES) {
      throw new Unavailable("the served device chain does not reach its head");
    }
    const page = await input.api.getUserDeviceChainResult(
      input.userId,
      links.length,
      input.request,
    );
    if (!page.ok) throw new Unavailable(page.message);
    if (!input.isCurrent()) throw new Unavailable("the sign-in ended");
    if (appendPage(links, page.data)) break;
  }
  if (links.length === 0) return null;
  const verified = await verifyUserDeviceChain({ identity, links });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

/** A read of the head's key envelopes and keyring that is under way. */
export type HeadKeysRead = ReturnType<
  DeviceChainReadInput["api"]["getUserDeviceKeysResult"]
>;

/**
 * Asks for the head's envelopes and keyring while the chain they belong to is
 * still being read, so a reader that needs both waits for one round trip
 * instead of two. `readVerifiedHead` judges the answer once the chain is
 * verified: a failure surfaces there, and an answer nobody reads is dropped.
 */
export function startHeadKeysRead(input: DeviceChainReadInput): HeadKeysRead {
  const read = input.api.getUserDeviceKeysResult(input.request);
  read.catch(() => undefined);
  return read;
}

/**
 * The head's envelopes and keyring, checked against the verified chain, or
 * null when the chain moved between the two reads and must be read again.
 * `keysRead` is a read started beside the chain's; without one it is made
 * here.
 */
export async function readVerifiedHead(
  input: DeviceChainReadInput,
  progress: UserDeviceChainProgress,
  keysRead: HeadKeysRead = input.api.getUserDeviceKeysResult(input.request),
) {
  const keys = await keysRead;
  if (!keys.ok) throw new Unavailable(keys.message);
  if (keys.data.head.stateHash !== progress.stateHashes.at(-1)) return null;
  const verified = await verifyUserDeviceHeadArtifacts({
    progress,
    keyEnvelopes: keys.data.keyEnvelopes,
    sealedUserKeyring: keys.data.sealedUserKeyring,
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

export async function revokeSessionBestEffort(
  api: Pick<ApiClient, "logout">,
  token: string,
): Promise<void> {
  try {
    await api.logout(token);
  } catch {
    // Best effort: temporary session expires on its own.
  }
}

async function restoreIdentitySnapshot(
  identity: Partial<
    Pick<Identity, "destroy" | "setDeviceBackedIdentity" | "setKeyPairs">
  >,
  previous: IdentitySnapshot,
): Promise<void> {
  if (previous.signingKeyPair || previous.encapsulationKeyPair) {
    await identity.setKeyPairs?.({
      encapsulationKeyPair: previous.encapsulationKeyPair,
      rootIdentity: previous.rootIdentity,
      seedPhrase: previous.seedPhrase,
      signingFingerprint: previous.signingFingerprint,
      signingKeyPair: previous.signingKeyPair,
    });
    return;
  }
  if (previous.rootIdentity) {
    await identity.setDeviceBackedIdentity?.(previous.rootIdentity);
    return;
  }
  identity.destroy?.();
}

export async function persistEnrolledDeviceIdentity(input: {
  readonly allowRecoveryReplacement?: boolean | undefined;
  readonly database: Pick<Database, "execSql" | "status">;
  readonly deviceKeys: UserDeviceKeys;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly pinLocalUserIdentity: (
    userId: string,
    candidate: LocalUserIdentityCandidate,
    assertCurrent?: () => void,
  ) => Promise<void>;
  readonly progress: UserDeviceChainProgress;
  readonly rootFingerprint: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningPublicKey: Uint8Array;
  readonly userId: string;
}): Promise<ReturnType<typeof userDeviceStateCheckpoint>> {
  assertDeviceKeysActive(input.progress, input.deviceKeys);
  const checkpoint = userDeviceStateCheckpoint(input.progress);
  await input.pinLocalUserIdentity(input.userId, {
    encapsulationPublicKey: input.rootRecoveryPublicKey,
    signingKeyFingerprint: input.rootFingerprint,
    signingPublicKey: input.rootSigningPublicKey,
  });
  const assertDbCurrent = () => {
    if (!isSameReadyDatabase(input.database, input.execSql)) {
      throw new Unavailable("local database changed during enrollment");
    }
  };
  const scope = {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  };
  if (input.allowRecoveryReplacement) {
    const existing = await loadUserDeviceEnrollment(input.execSql, scope);
    if (
      existing &&
      existing.status !== "removed" &&
      existing.deviceId !== input.deviceKeys.deviceId
    ) {
      const existingOnChain = input.progress.devices.find(
        (device) => device.deviceId === existing.deviceId,
      );
      if (existingOnChain && existingOnChain.removedVersion !== null) {
        await saveUserDeviceEnrollment(
          input.execSql,
          scope,
          { deviceId: existing.deviceId, status: "removed" },
          assertDbCurrent,
        );
      }
    }
  }
  await saveUserDeviceEnrollment(
    input.execSql,
    scope,
    {
      checkpoint,
      deviceId: input.deviceKeys.deviceId,
      encapsulationKeyPair: input.deviceKeys.encapsulationKeyPair,
      keyEpochSecrets: input.keyEpochSecrets,
      signingKeyPair: input.deviceKeys.signingKeyPair,
      status: "enrolled",
    },
    assertDbCurrent,
    { allowRecoveryReplacement: input.allowRecoveryReplacement },
  );
  return checkpoint;
}

export async function assertLocalEnrollmentAvailable(input: {
  readonly allowRecoveryReplacement?: boolean | undefined;
  readonly checkpoint: ReturnType<typeof userDeviceStateCheckpoint>;
  readonly deviceId: string;
  readonly execSql: NonNullable<Database["execSql"]>;
  readonly identityTrustDomain: string;
  readonly progress?: UserDeviceChainProgress | undefined;
  readonly userId: string;
}): Promise<void> {
  const existing = await loadUserDeviceEnrollment(input.execSql, {
    identityTrustDomain: input.identityTrustDomain,
    userId: input.userId,
  });
  if (!existing) return;
  const existingOnChain = input.progress?.devices.find(
    (device) => device.deviceId === existing.deviceId,
  );
  const removedOnVerifiedChain =
    Boolean(input.allowRecoveryReplacement) &&
    existing.status !== "removed" &&
    existing.deviceId !== input.deviceId &&
    existingOnChain !== undefined &&
    existingOnChain.removedVersion !== null;
  const stored = {
    chainStateHash:
      existing.status === "removed"
        ? ""
        : (existing.checkpoint?.stateHash ?? ""),
    chainVersion:
      existing.status === "removed"
        ? (existing.chainVersion ?? 0)
        : (existing.checkpoint?.version ?? 0),
    deviceId: existing.deviceId,
    status: removedOnVerifiedChain ? "removed" : existing.status,
  };
  const next = {
    chainStateHash: input.checkpoint.stateHash,
    chainVersion: input.checkpoint.version,
    deviceId: input.deviceId,
    status: "enrolled",
  };
  if (
    !mayReplaceUserDeviceEnrollment(stored, next, {
      allowRecoveryReplacement: input.allowRecoveryReplacement,
    })
  ) {
    throw new UserDeviceEnrollmentConflictError();
  }
}

export async function commitDeviceBackedIdentitySession(input: {
  readonly auth: Parameters<DevicePairingSessionCommitter>[0]["authentication"];
  readonly checkpoint: ReturnType<typeof userDeviceStateCheckpoint>;
  readonly commitAuthenticatedSession: DevicePairingSessionCommitter;
  readonly databaseId: string | null;
  readonly deviceFingerprint: string;
  readonly deviceKeys: UserDeviceKeys;
  readonly identity: Pick<Identity, "snapshot"> &
    Partial<
      Pick<Identity, "destroy" | "setDeviceBackedIdentity" | "setKeyPairs">
    >;
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly onCommitted?: (() => void) | undefined;
  readonly onUserEncryptionKeysChanged?:
    | ((
        scope: DeviceEncryptionKeyScope,
        secretKeys: readonly Uint8Array[],
      ) => void)
    | undefined;
  readonly persistEnrollment?: (() => Promise<void>) | undefined;
  readonly rollbackSession?: (() => void) | undefined;
  readonly rootFingerprint: string;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly rootSigningPublicKey: Uint8Array;
  readonly unavailableReason: string;
}): Promise<void> {
  if (!input.identity.setDeviceBackedIdentity) {
    throw new Unavailable(input.unavailableReason);
  }
  const previousIdentity = input.identity.snapshot;
  await input.identity.setDeviceBackedIdentity({
    encapsulationPublicKey: input.rootRecoveryPublicKey,
    signingFingerprint: input.rootFingerprint,
    signingPublicKey: input.rootSigningPublicKey,
  });
  let sessionCommitted = false;
  try {
    await input.commitAuthenticatedSession({
      authentication: input.auth,
      deviceKey: {
        deviceName: deviceSignerName({
          deviceId: input.deviceKeys.deviceId,
          stateHash: input.checkpoint.stateHash,
        }),
        fingerprint: input.deviceFingerprint,
        privateKey: new Uint8Array(
          input.deviceKeys.signingKeyPair.signingPrivateKey,
        ),
        publicKey: new Uint8Array(
          input.deviceKeys.signingKeyPair.signingPublicKey,
        ),
      },
      rootFingerprint: input.rootFingerprint,
    });
    sessionCommitted = true;
    await input.persistEnrollment?.();
  } catch (error) {
    if (sessionCommitted) input.rollbackSession?.();
    await restoreIdentitySnapshot(input.identity, previousIdentity);
    throw error;
  }
  input.onCommitted?.();
  input.onUserEncryptionKeysChanged?.(
    {
      databaseId: input.databaseId,
      rootFingerprint: input.rootFingerprint,
      userId: input.auth.userId,
    },
    deriveUserEncryptionSecretKeys(input.keyEpochSecrets),
  );
}

/**
 * The verified chain must hold this device active under the keys held here.
 * An `enrolled` row is stored only for such a device, which is what lets a
 * later sign-in that finds the head unchanged skip reading the chain again.
 */
function assertDeviceKeysActive(
  progress: UserDeviceChainProgress,
  deviceKeys: UserDeviceKeys,
): void {
  const ownDevice = progress.devices.find(
    (device) =>
      device.deviceId === deviceKeys.deviceId && device.removedVersion === null,
  );
  if (
    !ownDevice ||
    ownDevice.signingPublicKey !==
      bytesToBase64(deviceKeys.signingKeyPair.signingPublicKey) ||
    ownDevice.encapsulationPublicKey !==
      bytesToBase64(deviceKeys.encapsulationKeyPair.publicKey)
  ) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      "This device's keys are not active in the verified device chain",
    );
  }
}

function assertDeviceActiveInVerifiedChain(
  progress: UserDeviceChainProgress,
  deviceKeys: UserDeviceKeys,
  expectedHeadStateHash: string,
): void {
  if (!progress.stateHashes.includes(expectedHeadStateHash)) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "The approved pairing state hash is absent from the verified device chain",
    );
  }
  assertDeviceKeysActive(progress, deviceKeys);
}

export async function readAndUnwrapPairedChain(input: {
  readonly api: Pick<
    ApiClient,
    "getUserDeviceChainResult" | "getUserDeviceKeysResult"
  >;
  readonly approved: {
    readonly headStateHash: string;
    readonly rootRecoveryPublicKey: Uint8Array;
    readonly rootSigningPublicKey: Uint8Array;
    readonly userId: string;
  };
  readonly deviceKeys: UserDeviceKeys;
  readonly maxAttempts: number;
  readonly timeoutMs: number;
}): Promise<{
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly progress: UserDeviceChainProgress;
}> {
  const signal = AbortSignal.timeout(input.timeoutMs);
  const deadlinedInput: DeviceChainReadInput = {
    api: input.api,
    isCurrent: () => !signal.aborted,
    request: { reportErrors: false, signal },
    userId: input.approved.userId,
  };
  const identity = {
    rootRecoveryPublicKey: input.approved.rootRecoveryPublicKey,
    rootSigningPublicKey: input.approved.rootSigningPublicKey,
    userId: input.approved.userId,
  };
  for (let tries = 0; tries < input.maxAttempts; tries += 1) {
    const progress = await readChain(deadlinedInput, identity);
    if (!progress) {
      throw new KeyingVerificationError(
        "rollback",
        "The server returned an empty device chain after pairing approval",
      );
    }
    assertDeviceActiveInVerifiedChain(
      progress,
      input.deviceKeys,
      input.approved.headStateHash,
    );
    const head = await readVerifiedHead(deadlinedInput, progress);
    if (!head) continue;
    const keyEpochSecrets = await recoverUserKeyEpochSecrets({
      deviceId: input.deviceKeys.deviceId,
      secretKey: input.deviceKeys.encapsulationKeyPair.secretKey,
      verified: head,
    });
    return { keyEpochSecrets, progress };
  }
  throw new Unavailable("the device chain kept changing during pairing");
}
