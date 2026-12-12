import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { toFingerprint } from "../../primitives/fingerprint";
import { compareCanonicalStrings, throwVerification } from "../core/shared";
import {
  openUserDeviceDescriptor,
  sealUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "./userDeviceDescriptor";
import { openUserDeviceLabel, sealUserDeviceLabel } from "./userDeviceLabel";
import { signUserDeviceState } from "./userDeviceState";
import {
  type VerifiedUserDeviceStateBundle,
  verifyUserDeviceStateBundle,
} from "./userDeviceStateBundle";
import { activeUserDevices } from "./userDeviceStateTransition";
import {
  type UnsignedUserDeviceState,
  USER_DEVICE_STATE_SUITE,
  type UserDeviceChainDevice,
  type UserDeviceChainProgress,
  type UserDeviceEntry,
  type UserDeviceStateBundle,
  type UserRootIdentity,
} from "./userDeviceStateTypes";
import {
  computeUserKeyEnvelopesHash,
  wrapUserKeyEpochSecret,
} from "./userKeyEnvelopes";
import {
  computeUserEncryptionKeyFingerprint,
  deriveUserEncryptionKeyPair,
} from "./userKeyEpoch";
import { computeSealedUserKeyringHash, sealUserKeyring } from "./userKeyring";

/**
 * A device to add: its public keys, an optional display name, and an optional
 * descriptor of its platform and operating system.
 */
export interface AuthoredUserDevice {
  readonly deviceId: string;
  readonly signingPublicKey: Uint8Array;
  readonly encapsulationPublicKey: Uint8Array;
  readonly label: string | null;
  readonly descriptor: UserDeviceDescriptor | null;
}

export type UserDeviceStateAuthor =
  | { readonly kind: "root"; readonly signingPrivateKey: Uint8Array }
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly signingPrivateKey: Uint8Array;
    };

export interface AuthorUserDeviceStateInput {
  readonly identity: UserRootIdentity;
  /** The verified chain to extend, or null to author genesis. */
  readonly progress: UserDeviceChainProgress | null;
  readonly addDevices: readonly AuthoredUserDevice[];
  readonly removeDeviceIds: readonly string[];
  /**
   * Optional label updates for kept active devices (`deviceId -> new label or
   * null to clear`). Devices absent from this map carry their existing label.
   */
  readonly updateDeviceLabels?:
    | Readonly<Record<string, string | null>>
    | undefined;
  /**
   * Optional descriptor updates for kept active devices, like
   * `updateDeviceLabels`: any active device may rewrite or clear another's.
   */
  readonly updateDeviceDescriptors?:
    | Readonly<Record<string, UserDeviceDescriptor | null>>
    | undefined;
  /**
   * Every key epoch's secret, oldest first, ending with the secret of the
   * state being authored. Appending a fresh secret rotates the key epoch.
   */
  readonly keyEpochSecrets: readonly Uint8Array[];
  readonly signer: UserDeviceStateAuthor;
  readonly signedAt: string;
}

export interface AuthoredUserDeviceState extends VerifiedUserDeviceStateBundle {
  readonly bundle: UserDeviceStateBundle;
}

function requireSecret(
  secrets: readonly Uint8Array[],
  keyEpoch: number,
): Uint8Array {
  const secret = secrets[keyEpoch - 1];
  if (!secret) {
    throwVerification(
      "missing_dependency",
      `authoring a user device state needs the secret of key epoch ${keyEpoch}`,
    );
  }
  return secret;
}

interface SealedFieldInput {
  readonly secret: Uint8Array;
  readonly userId: string;
  readonly deviceId: string;
}

/** How one sealed device field opens and seals, for carrying it across epochs. */
interface SealedFieldCodec<T> {
  open(input: SealedFieldInput & { readonly sealed: string }): Promise<T>;
  seal(input: SealedFieldInput & { readonly value: T }): Promise<string>;
}

const LABEL_FIELD: SealedFieldCodec<string> = {
  open: ({ sealed, ...input }) =>
    openUserDeviceLabel({ ...input, encryptedLabel: sealed }),
  seal: ({ value, ...input }) =>
    sealUserDeviceLabel({ ...input, label: value }),
};

const DESCRIPTOR_FIELD: SealedFieldCodec<UserDeviceDescriptor> = {
  open: ({ sealed, ...input }) =>
    openUserDeviceDescriptor({ ...input, encryptedDescriptor: sealed }),
  seal: ({ value, ...input }) =>
    sealUserDeviceDescriptor({ ...input, descriptor: value }),
};

/**
 * A kept device's label or descriptor: reused within a key epoch, re-sealed
 * across one. Any active device may write either, so one that does not open is
 * dropped, not allowed to stop the rotation that removes whoever wrote it.
 */
async function carrySealedField<T>(
  codec: SealedFieldCodec<T>,
  input: {
    readonly deviceId: string;
    readonly sealed: string | null;
    readonly head: UnsignedUserDeviceState;
    readonly secrets: readonly Uint8Array[];
    readonly currentSecret: Uint8Array;
  },
): Promise<string | null> {
  const { currentSecret, deviceId, head, sealed, secrets } = input;
  if (sealed === null || head.keyEpoch === secrets.length) return sealed;
  const value = await codec
    .open({
      secret: requireSecret(secrets, head.keyEpoch),
      userId: head.userId,
      deviceId,
      sealed,
    })
    .catch(() => null);
  return value === null
    ? null
    : codec.seal({
        secret: currentSecret,
        userId: head.userId,
        deviceId,
        value,
      });
}

function keptDevices(
  progress: UserDeviceChainProgress | null,
  removeDeviceIds: readonly string[],
): UserDeviceChainDevice[] {
  const active = progress ? activeUserDevices(progress) : [];
  const removed = new Set(removeDeviceIds);
  if (
    removed.size !== removeDeviceIds.length ||
    removeDeviceIds.some(
      (deviceId) => !active.some((device) => device.deviceId === deviceId),
    )
  ) {
    throwVerification(
      "missing_dependency",
      "a user device state can remove only devices the head holds active",
    );
  }
  return active.filter((device) => !removed.has(device.deviceId));
}

/** Refuses an update for a device the state does not keep active. */
function assertUpdatesKept(
  updates: Readonly<Record<string, unknown>> | undefined,
  keptIds: ReadonlySet<string>,
  field: string,
): void {
  for (const deviceId of Object.keys(updates ?? {})) {
    if (!keptIds.has(deviceId)) {
      throwVerification(
        "missing_dependency",
        `a user device ${field} update may target only a kept active device`,
      );
    }
  }
}

/**
 * A kept device's sealed field: sealed afresh under `currentSecret` when
 * `updates` names the device (null clears it), otherwise carried from the head.
 */
async function keptSealedField<T>(
  codec: SealedFieldCodec<T>,
  updates: Readonly<Record<string, T | null>> | undefined,
  input: {
    readonly deviceId: string;
    readonly sealed: string | null;
    readonly head: UnsignedUserDeviceState | undefined;
    readonly secrets: readonly Uint8Array[];
    readonly currentSecret: Uint8Array;
    readonly userId: string;
  },
): Promise<string | null> {
  const { currentSecret, deviceId, head, sealed, secrets, userId } = input;
  if (updates && Object.hasOwn(updates, deviceId)) {
    const value = updates[deviceId] ?? null;
    return value === null
      ? null
      : codec.seal({ secret: currentSecret, userId, deviceId, value });
  }
  return head
    ? carrySealedField(codec, {
        deviceId,
        sealed,
        head,
        secrets,
        currentSecret,
      })
    : null;
}

async function keptDeviceEntries(
  input: AuthorUserDeviceStateInput,
  kept: readonly UserDeviceChainDevice[],
  currentSecret: Uint8Array,
): Promise<UserDeviceEntry[]> {
  const head = input.progress?.head;
  const keptIds = new Set(kept.map((device) => device.deviceId));
  assertUpdatesKept(input.updateDeviceLabels, keptIds, "label");
  assertUpdatesKept(input.updateDeviceDescriptors, keptIds, "descriptor");
  return Promise.all(
    kept.map(async (device) => {
      const entry = head?.devices.find(
        (candidate) => candidate.deviceId === device.deviceId,
      );
      const field = {
        deviceId: device.deviceId,
        head: entry ? head : undefined,
        secrets: input.keyEpochSecrets,
        currentSecret,
        userId: input.identity.userId,
      };
      return {
        deviceId: device.deviceId,
        signingKeyFingerprint: device.signingKeyFingerprint,
        encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
        addedAt: device.addedAt,
        encryptedLabel: await keptSealedField(
          LABEL_FIELD,
          input.updateDeviceLabels,
          { ...field, sealed: entry?.encryptedLabel ?? null },
        ),
        encryptedDescriptor: await keptSealedField(
          DESCRIPTOR_FIELD,
          input.updateDeviceDescriptors,
          { ...field, sealed: entry?.encryptedDescriptor ?? null },
        ),
      };
    }),
  );
}

function addedDeviceEntries(
  input: AuthorUserDeviceStateInput,
  currentSecret: Uint8Array,
): Promise<UserDeviceEntry[]> {
  return Promise.all(
    input.addDevices.map(async (device) => ({
      deviceId: device.deviceId,
      signingKeyFingerprint: await toFingerprint(device.signingPublicKey),
      encapsulationKeyFingerprint: await toFingerprint(
        device.encapsulationPublicKey,
      ),
      addedAt: input.signedAt,
      encryptedLabel:
        device.label === null
          ? null
          : await sealUserDeviceLabel({
              secret: currentSecret,
              userId: input.identity.userId,
              deviceId: device.deviceId,
              label: device.label,
            }),
      encryptedDescriptor:
        device.descriptor === null
          ? null
          : await sealUserDeviceDescriptor({
              secret: currentSecret,
              userId: input.identity.userId,
              deviceId: device.deviceId,
              descriptor: device.descriptor,
            }),
    })),
  );
}

/** The signer fields, refusing a device the chain has never held. */
async function signerFields(
  input: AuthorUserDeviceStateInput,
): Promise<
  Pick<
    UnsignedUserDeviceState,
    "signerDeviceId" | "signerKeyFingerprint" | "signerKind"
  >
> {
  const { signer } = input;
  if (signer.kind === "root") {
    return {
      signerKind: "root",
      signerDeviceId: null,
      signerKeyFingerprint: await toFingerprint(
        input.identity.rootSigningPublicKey,
      ),
    };
  }
  const device = input.progress?.devices.find(
    (candidate) => candidate.deviceId === signer.deviceId,
  );
  if (!device) {
    throwVerification("unauthorized", "signing device is not in the chain");
  }
  return {
    signerKind: "device",
    signerDeviceId: signer.deviceId,
    signerKeyFingerprint: device.signingKeyFingerprint,
  };
}

/**
 * The secrets must be the chain's own, in order. No verifier can see inside
 * the keyring, so a wrong or reordered predecessor sealed here would verify
 * and then fail whichever device later opened it.
 */
async function assertChainSecrets(
  progress: UserDeviceChainProgress | null,
  secrets: readonly Uint8Array[],
): Promise<void> {
  for (const epoch of progress?.keyEpochs ?? []) {
    if (
      (await computeUserEncryptionKeyFingerprint(
        requireSecret(secrets, epoch.keyEpoch),
      )) !== epoch.userEncryptionKeyFingerprint
    ) {
      throwVerification(
        "hash_mismatch",
        `secret of key epoch ${epoch.keyEpoch} is not the one the chain holds`,
      );
    }
  }
}

/**
 * Builds, signs, and verifies the next state of a user's device chain: genesis
 * when `progress` is null, otherwise a pairing, a revocation, a rotation, or a
 * root recovery, depending on the devices added and removed and on whether
 * `keyEpochSecrets` grew. It wraps the current key epoch to every active device
 * and the recovery key afresh, and returns only a bundle the verifier accepts,
 * so a refused request (a removal without a new key epoch, say) throws here
 * rather than at the server.
 */
export async function authorUserDeviceState(
  input: AuthorUserDeviceStateInput,
): Promise<AuthoredUserDeviceState> {
  const { identity, progress } = input;
  const secrets = input.keyEpochSecrets;
  const currentSecret = requireSecret(secrets, secrets.length || 1);
  await assertChainSecrets(progress, secrets);
  const userEncryptionPublicKey =
    deriveUserEncryptionKeyPair(currentSecret).publicKey;
  const kept = keptDevices(progress, input.removeDeviceIds);
  const keyEnvelopes = await wrapUserKeyEpochSecret({
    secret: currentSecret,
    devices: [
      ...kept.map((device) => ({
        deviceId: device.deviceId,
        encapsulationPublicKey: base64ToBytes(device.encapsulationPublicKey),
      })),
      ...input.addDevices,
    ],
    rootRecoveryPublicKey: identity.rootRecoveryPublicKey,
  });
  const sealedUserKeyring =
    secrets.length > 1
      ? await sealUserKeyring({
          userId: identity.userId,
          currentSecret,
          predecessorSecrets: secrets.slice(0, -1),
        })
      : null;
  const state = await signUserDeviceState(
    {
      suite: USER_DEVICE_STATE_SUITE,
      userId: identity.userId,
      version: (progress?.head.version ?? 0) + 1,
      prevStateHash: progress?.stateHashes.at(-1) ?? null,
      keyEpoch: secrets.length,
      rootSigningKeyFingerprint: await toFingerprint(
        identity.rootSigningPublicKey,
      ),
      rootRecoveryKeyFingerprint: await toFingerprint(
        identity.rootRecoveryPublicKey,
      ),
      userEncryptionKeyFingerprint: await toFingerprint(
        userEncryptionPublicKey,
      ),
      devices: [
        ...(await keptDeviceEntries(input, kept, currentSecret)),
        ...(await addedDeviceEntries(input, currentSecret)),
      ],
      keyEnvelopesHash: await computeUserKeyEnvelopesHash(keyEnvelopes),
      sealedUserKeyringHash: sealedUserKeyring
        ? await computeSealedUserKeyringHash(sealedUserKeyring)
        : null,
      signedAt: input.signedAt,
      ...(await signerFields(input)),
    },
    input.signer.signingPrivateKey,
  );
  const bundle: UserDeviceStateBundle = {
    link: {
      state,
      addedDeviceKeys: input.addDevices
        .map((device) => ({
          deviceId: device.deviceId,
          signingPublicKey: bytesToBase64(device.signingPublicKey),
          encapsulationPublicKey: bytesToBase64(device.encapsulationPublicKey),
        }))
        .sort((left, right) =>
          compareCanonicalStrings(left.deviceId, right.deviceId),
        ),
      userEncryptionPublicKey:
        progress?.head.keyEpoch === secrets.length
          ? null
          : bytesToBase64(userEncryptionPublicKey),
    },
    keyEnvelopes,
    sealedUserKeyring,
  };
  const verified = await verifyUserDeviceStateBundle({
    identity,
    progress,
    bundle,
  });
  if (!verified.ok) throw verified.error;
  return { ...verified.value, bundle };
}
