import {
  computeUserDeviceStateHash,
  toFingerprint,
  type UnsignedUserDeviceState,
  USER_DEVICE_STATE_SUITE,
  type UserDeviceChainDevice,
  type UserDeviceChainKeyEpoch,
  type UserDeviceChainProgress,
  type UserDeviceEntry,
  type UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
  MAX_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";

/*
 * A verified device chain as the checkpoint store keeps it, and the checks
 * that decide whether a stored one may stand in for reading the chain again.
 *
 * A restored chain is not verified again, so whatever it says about who may
 * sign next is what later links are verified against. `restoreStoredChain`
 * therefore takes only a chain whose head is the state the checkpoint pins:
 * the head's hash is recomputed and must be the checkpoint's, and every
 * active device and the current key epoch must be the ones that head names,
 * under public keys that hash to the fingerprints it signs. A stored chain
 * can then authorize nothing the checkpoint does not already pin. Devices the
 * chain removed, earlier key epochs, and earlier versions' hashes are not
 * covered by the head's hash: they rest on the local database, as the pins
 * and checkpoints beside them do. They must still have the shape every chain
 * the verifier accepts has (`assertHistoryShape`), so no stored entry can
 * stand in front of one the head covers.
 *
 * Anything that fails here is not evidence against the server. The caller
 * drops the stored chain and reads from genesis, exactly as a device that
 * never stored one.
 */

class Unusable extends Error {}

function unusable(): never {
  throw new Unusable("stored device chain progress is unusable");
}

type Field = (name: string) => unknown;

/** Reads the fields of an object that has exactly `names` as its own keys. */
function fields(value: unknown, names: readonly string[]): Field {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  ) {
    return unusable();
  }
  return (name) => Reflect.get(value, name);
}

function text(value: unknown): string {
  return typeof value === "string" && value.isWellFormed() ? value : unusable();
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : unusable();
}

/** An array of at most `limit` entries, the most a verified chain holds. */
function list(value: unknown, limit: number): readonly unknown[] {
  return Array.isArray(value) && value.length <= limit ? value : unusable();
}

function signerKind(value: unknown): UnsignedUserDeviceState["signerKind"] {
  return value === "device" || value === "root" ? value : unusable();
}

const ENTRY_FIELDS = [
  "deviceId",
  "signingKeyFingerprint",
  "encapsulationKeyFingerprint",
  "addedAt",
  "encryptedLabel",
  "encryptedDescriptor",
];

function readEntry(value: unknown): UserDeviceEntry {
  const entry = fields(value, ENTRY_FIELDS);
  return {
    deviceId: text(entry("deviceId")),
    signingKeyFingerprint: text(entry("signingKeyFingerprint")),
    encapsulationKeyFingerprint: text(entry("encapsulationKeyFingerprint")),
    addedAt: text(entry("addedAt")),
    encryptedLabel: nullableText(entry("encryptedLabel")),
    encryptedDescriptor: nullableText(entry("encryptedDescriptor")),
  };
}

const HEAD_FIELDS = [
  "suite",
  "userId",
  "version",
  "prevStateHash",
  "keyEpoch",
  "rootSigningKeyFingerprint",
  "rootRecoveryKeyFingerprint",
  "userEncryptionKeyFingerprint",
  "devices",
  "keyEnvelopesHash",
  "sealedUserKeyringHash",
  "signedAt",
  "signerKind",
  "signerDeviceId",
  "signerKeyFingerprint",
];

function readHead(value: unknown): UnsignedUserDeviceState {
  const head = fields(value, HEAD_FIELDS);
  if (head("suite") !== USER_DEVICE_STATE_SUITE) return unusable();
  return {
    suite: USER_DEVICE_STATE_SUITE,
    userId: text(head("userId")),
    version: count(head("version")),
    prevStateHash: nullableText(head("prevStateHash")),
    keyEpoch: count(head("keyEpoch")),
    rootSigningKeyFingerprint: text(head("rootSigningKeyFingerprint")),
    rootRecoveryKeyFingerprint: text(head("rootRecoveryKeyFingerprint")),
    userEncryptionKeyFingerprint: text(head("userEncryptionKeyFingerprint")),
    devices: list(head("devices"), MAX_USER_DEVICES).map(readEntry),
    keyEnvelopesHash: text(head("keyEnvelopesHash")),
    sealedUserKeyringHash: nullableText(head("sealedUserKeyringHash")),
    signedAt: text(head("signedAt")),
    signerKind: signerKind(head("signerKind")),
    signerDeviceId: nullableText(head("signerDeviceId")),
    signerKeyFingerprint: text(head("signerKeyFingerprint")),
  };
}

const DEVICE_FIELDS = [
  "deviceId",
  "signingPublicKey",
  "encapsulationPublicKey",
  "signingKeyFingerprint",
  "encapsulationKeyFingerprint",
  "addedAt",
  "addedVersion",
  "removedVersion",
];

function readDevice(value: unknown): UserDeviceChainDevice {
  const device = fields(value, DEVICE_FIELDS);
  return {
    deviceId: text(device("deviceId")),
    signingPublicKey: text(device("signingPublicKey")),
    encapsulationPublicKey: text(device("encapsulationPublicKey")),
    signingKeyFingerprint: text(device("signingKeyFingerprint")),
    encapsulationKeyFingerprint: text(device("encapsulationKeyFingerprint")),
    addedAt: text(device("addedAt")),
    addedVersion: count(device("addedVersion")),
    removedVersion:
      device("removedVersion") === null
        ? null
        : count(device("removedVersion")),
  };
}

const KEY_EPOCH_FIELDS = [
  "keyEpoch",
  "userEncryptionPublicKey",
  "userEncryptionKeyFingerprint",
  "openedVersion",
];

function readKeyEpoch(value: unknown): UserDeviceChainKeyEpoch {
  const epoch = fields(value, KEY_EPOCH_FIELDS);
  return {
    keyEpoch: count(epoch("keyEpoch")),
    userEncryptionPublicKey: text(epoch("userEncryptionPublicKey")),
    userEncryptionKeyFingerprint: text(epoch("userEncryptionKeyFingerprint")),
    openedVersion: count(epoch("openedVersion")),
  };
}

const PROGRESS_FIELDS = [
  "userId",
  "rootSigningKeyFingerprint",
  "rootRecoveryKeyFingerprint",
  "head",
  "stateHashes",
  "devices",
  "keyEpochs",
];

/** The stored value as the type says, or `Unusable` for any other shape. */
function readProgress(value: unknown): UserDeviceChainProgress {
  const progress = fields(value, PROGRESS_FIELDS);
  return {
    userId: text(progress("userId")),
    rootSigningKeyFingerprint: text(progress("rootSigningKeyFingerprint")),
    rootRecoveryKeyFingerprint: text(progress("rootRecoveryKeyFingerprint")),
    head: readHead(progress("head")),
    stateHashes: list(
      progress("stateHashes"),
      MAX_USER_DEVICE_STATE_VERSION,
    ).map(text),
    devices: list(progress("devices"), MAX_USER_LIFETIME_DEVICES).map(
      readDevice,
    ),
    keyEpochs: list(progress("keyEpochs"), MAX_USER_KEY_EPOCH).map(
      readKeyEpoch,
    ),
  };
}

function need(holds: boolean): void {
  if (!holds) unusable();
}

/** A public key must be the one its fingerprint names. */
async function assertKeyHashesTo(
  publicKey: string,
  fingerprint: string,
): Promise<void> {
  need((await toFingerprint(base64ToBytes(publicKey))) === fingerprint);
}

/** The devices the chain holds active are exactly the ones its head names. */
function assertActiveDevicesAreTheHeads(
  progress: UserDeviceChainProgress,
): void {
  const active = progress.devices.filter(
    (device) => device.removedVersion === null,
  );
  const named = new Map(
    progress.head.devices.map((entry) => [entry.deviceId, entry]),
  );
  need(
    named.size === progress.head.devices.length && named.size === active.length,
  );
  for (const device of active) {
    const entry = named.get(device.deviceId);
    need(
      entry !== undefined &&
        entry.signingKeyFingerprint === device.signingKeyFingerprint &&
        entry.encapsulationKeyFingerprint ===
          device.encapsulationKeyFingerprint &&
        entry.addedAt === device.addedAt,
    );
  }
}

/**
 * What the head's hash does not cover has the shape of a chain's history, as
 * the verifier builds it (`keying/device/transition.rs` and `chain.rs` of
 * `@tearleads/core`). Each rule holds for every chain verified from genesis:
 *
 * - A device id is held once. A removed id never returns and a state names an
 *   id once, so a signer is looked up among entries with distinct ids and no
 *   stored entry can shadow the one the head names.
 * - A device is added by a state of the chain and removed, if at all, by a
 *   later one.
 * - No two versions share a state hash, so a cited hash names one version.
 * - Genesis opens key epoch 1, and each later epoch opens at a later state.
 */
function assertHistoryShape(progress: UserDeviceChainProgress): void {
  const { devices, head, keyEpochs, stateHashes } = progress;
  need(
    new Set(devices.map((device) => device.deviceId)).size === devices.length &&
      new Set(stateHashes).size === stateHashes.length &&
      keyEpochs[0]?.openedVersion === 1,
  );
  for (const device of devices) {
    need(
      device.addedVersion <= head.version &&
        (device.removedVersion === null ||
          (device.addedVersion < device.removedVersion &&
            device.removedVersion <= head.version)),
    );
  }
  keyEpochs.forEach((epoch, index) => {
    const earlier = keyEpochs[index - 1]?.openedVersion ?? 0;
    need(
      epoch.keyEpoch === index + 1 &&
        earlier < epoch.openedVersion &&
        epoch.openedVersion <= head.version,
    );
  });
}

/** The chain's own account of itself agrees with the head it ends at. */
function assertChainEndsAtHead(progress: UserDeviceChainProgress): void {
  const { head, keyEpochs, stateHashes } = progress;
  need(
    progress.userId === head.userId &&
      progress.rootSigningKeyFingerprint === head.rootSigningKeyFingerprint &&
      progress.rootRecoveryKeyFingerprint === head.rootRecoveryKeyFingerprint &&
      stateHashes.length === head.version &&
      (stateHashes.at(-2) ?? null) === head.prevStateHash &&
      keyEpochs.length === head.keyEpoch &&
      keyEpochs.at(-1)?.userEncryptionKeyFingerprint ===
        head.userEncryptionKeyFingerprint,
  );
  assertHistoryShape(progress);
  assertActiveDevicesAreTheHeads(progress);
}

async function assertKeysMatchFingerprints(
  progress: UserDeviceChainProgress,
): Promise<void> {
  for (const device of progress.devices) {
    await assertKeyHashesTo(
      device.signingPublicKey,
      device.signingKeyFingerprint,
    );
    await assertKeyHashesTo(
      device.encapsulationPublicKey,
      device.encapsulationKeyFingerprint,
    );
  }
  for (const epoch of progress.keyEpochs) {
    await assertKeyHashesTo(
      epoch.userEncryptionPublicKey,
      epoch.userEncryptionKeyFingerprint,
    );
  }
}

/** The root identity and checkpoint a stored chain must be the chain of. */
interface StoredChainBinding {
  readonly checkpoint: UserDeviceStateCheckpoint;
  readonly rootRecoveryKeyFingerprint: string;
  readonly rootSigningKeyFingerprint: string;
}

/**
 * The text the checkpoint store keeps for a verified chain: the fields its
 * type names and no others. It refuses nothing, so storing a chain cannot
 * fail a read that verified it; `restoreStoredChain` judges the text later.
 */
export function encodeStoredChain(progress: UserDeviceChainProgress): string {
  const { head } = progress;
  const stored: UserDeviceChainProgress = {
    userId: progress.userId,
    rootSigningKeyFingerprint: progress.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: progress.rootRecoveryKeyFingerprint,
    head: {
      suite: head.suite,
      userId: head.userId,
      version: head.version,
      prevStateHash: head.prevStateHash,
      keyEpoch: head.keyEpoch,
      rootSigningKeyFingerprint: head.rootSigningKeyFingerprint,
      rootRecoveryKeyFingerprint: head.rootRecoveryKeyFingerprint,
      userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
      devices: head.devices.map((entry) => ({
        deviceId: entry.deviceId,
        signingKeyFingerprint: entry.signingKeyFingerprint,
        encapsulationKeyFingerprint: entry.encapsulationKeyFingerprint,
        addedAt: entry.addedAt,
        encryptedLabel: entry.encryptedLabel,
        encryptedDescriptor: entry.encryptedDescriptor,
      })),
      keyEnvelopesHash: head.keyEnvelopesHash,
      sealedUserKeyringHash: head.sealedUserKeyringHash,
      signedAt: head.signedAt,
      signerKind: head.signerKind,
      signerDeviceId: head.signerDeviceId,
      signerKeyFingerprint: head.signerKeyFingerprint,
    },
    stateHashes: [...progress.stateHashes],
    devices: progress.devices.map((device) => ({
      deviceId: device.deviceId,
      signingPublicKey: device.signingPublicKey,
      encapsulationPublicKey: device.encapsulationPublicKey,
      signingKeyFingerprint: device.signingKeyFingerprint,
      encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
      addedAt: device.addedAt,
      addedVersion: device.addedVersion,
      removedVersion: device.removedVersion,
    })),
    keyEpochs: progress.keyEpochs.map((epoch) => ({
      keyEpoch: epoch.keyEpoch,
      userEncryptionPublicKey: epoch.userEncryptionPublicKey,
      userEncryptionKeyFingerprint: epoch.userEncryptionKeyFingerprint,
      openedVersion: epoch.openedVersion,
    })),
  };
  return JSON.stringify(stored);
}

/**
 * The chain `stored` holds, when it is the chain `binding.checkpoint` pins
 * for that root identity; otherwise null, whatever is wrong with it.
 */
export async function restoreStoredChain(
  stored: string | null,
  binding: StoredChainBinding,
): Promise<UserDeviceChainProgress | null> {
  if (stored === null) return null;
  try {
    const progress = readProgress(JSON.parse(stored));
    const { checkpoint } = binding;
    need(
      progress.userId === checkpoint.userId &&
        progress.rootSigningKeyFingerprint ===
          binding.rootSigningKeyFingerprint &&
        progress.rootRecoveryKeyFingerprint ===
          binding.rootRecoveryKeyFingerprint &&
        progress.head.version === checkpoint.version &&
        progress.stateHashes.at(-1) === checkpoint.stateHash,
    );
    assertChainEndsAtHead(progress);
    need(
      (await computeUserDeviceStateHash(progress.head)) ===
        checkpoint.stateHash,
    );
    await assertKeysMatchFingerprints(progress);
    return progress;
  } catch {
    // Unparsable text, another shape, another chain, or a head the core
    // refuses: none of it is the server's doing.
    return null;
  }
}
