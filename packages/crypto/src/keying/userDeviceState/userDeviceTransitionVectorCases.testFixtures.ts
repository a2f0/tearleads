import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
  MAX_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import type {
  SignedUserDeviceState,
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
} from "./userDeviceStateTypes";
import type { UserDeviceVectorScene } from "./userDeviceVectorScene.testFixtures";

export const MISMATCH = "getUserDeviceStateTransitionMismatch";
export const ADVANCE = "advanceUserDeviceChain";

const OTHER_HASH = "a".repeat(64);
const OTHER_ID = "123e4567-e89b-42d3-a456-426614174000";

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`the scene has no ${name}`);
  return value;
}

function unsignedOf(state: SignedUserDeviceState): UnsignedUserDeviceState {
  const { signature: _signature, ...unsigned } = state;
  return unsigned;
}

interface Transition {
  readonly previous: UserDeviceChainProgress | null;
  readonly next: UnsignedUserDeviceState;
  /** Removed devices to put ahead of the chain's own. */
  readonly retired?: number;
}

function sceneStates(scene: UserDeviceVectorScene) {
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const state = (index: number) =>
    unsignedOf(required(scene.bundles[index], "bundle").link.state);
  const headHash = (held: UserDeviceChainProgress) =>
    required(held.stateHashes.at(-1), "head hash");
  // Version 2: the laptop has paired the phone.
  const previous = progress(1);
  const laptopId = state(1).signerDeviceId;
  const laptop = required(
    previous.head.devices.find((device) => device.deviceId === laptopId),
    "laptop",
  );
  const phone = required(
    previous.head.devices.find((device) => device.deviceId !== laptopId),
    "phone",
  );
  const signedAt = "2026-02-01T00:00:00.000Z";
  const tablet = {
    ...required(
      state(3).devices.find(
        (device) =>
          device.deviceId !== laptop.deviceId &&
          device.deviceId !== phone.deviceId,
      ),
      "tablet",
    ),
    addedAt: signedAt,
  };
  // A version 3 in which the laptop pairs the tablet.
  const next: UnsignedUserDeviceState = {
    ...state(1),
    version: 3,
    prevStateHash: headHash(previous),
    devices: [laptop, phone, tablet],
    signedAt,
  };
  const root = {
    signerKind: "root" as const,
    signerDeviceId: null,
    signerKeyFingerprint: next.rootSigningKeyFingerprint,
  };
  return {
    progress,
    state,
    headHash,
    previous,
    laptop,
    phone,
    tablet,
    signedAt,
    next,
    root,
  };
}

/** The chains and states every transition case is a change to. */
function transitionParts(scene: UserDeviceVectorScene) {
  const states = sceneStates(scene);
  const { progress, headHash, previous, laptop, phone, tablet } = states;
  const swapPhone = (change: object) => [
    laptop,
    { ...phone, ...change },
    tablet,
  ];
  // Version 3: the phone has rotated the key epoch.
  const rotated = progress(2);
  const afterRotation: UnsignedUserDeviceState = {
    ...rotated.head,
    version: 4,
    prevStateHash: headHash(rotated),
  };
  // Version 5: the laptop has revoked the phone.
  const revoked = progress(4);
  const afterRevocation: UnsignedUserDeviceState = {
    ...revoked.head,
    version: 6,
    prevStateHash: headHash(revoked),
  };
  const returning = (change: object) => ({
    previous: revoked,
    next: {
      ...afterRevocation,
      devices: [
        ...afterRevocation.devices,
        {
          ...phone,
          deviceId: OTHER_ID,
          signingKeyFingerprint: "c".repeat(64),
          encapsulationKeyFingerprint: "d".repeat(64),
          addedAt: afterRevocation.signedAt,
          ...change,
        },
      ],
    },
  });
  const withHead = (
    head: Partial<UnsignedUserDeviceState>,
  ): UserDeviceChainProgress => ({
    ...previous,
    head: { ...previous.head, ...head },
  });
  const lifetime = MAX_USER_LIFETIME_DEVICES - previous.devices.length;
  const deviceLifetime =
    MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - previous.devices.length;
  const newEpoch = { keyEpoch: 2, sealedUserKeyringHash: OTHER_HASH };
  return {
    ...states,
    swapPhone,
    rotated,
    afterRotation,
    revoked,
    afterRevocation,
    returning,
    withHead,
    lifetime,
    deviceLifetime,
    newEpoch,
  };
}

type Parts = ReturnType<typeof transitionParts>;
type Transitions = Record<string, Transition>;

/** Who a successor belongs to, what it follows, and who signed it. */
function successionTransitions(parts: Parts): Transitions {
  const { state, previous, laptop, phone, tablet, next, root } = parts;
  const { revoked, afterRevocation } = parts;
  return {
    "a valid successor": { previous, next },
    "a root-signed successor": { previous, next: { ...next, ...root } },
    genesis: { previous: null, next: state(0) },
    "a genesis at version 3": { previous: null, next },
    "a device-signed genesis": {
      previous: null,
      next: {
        ...state(0),
        signerKind: "device",
        signerDeviceId: laptop.deviceId,
        signerKeyFingerprint: laptop.signingKeyFingerprint,
      },
    },
    "another user": { previous, next: { ...next, userId: OTHER_ID } },
    "another root signing key": {
      previous,
      next: { ...next, rootSigningKeyFingerprint: OTHER_HASH },
    },
    "another root recovery key": {
      previous,
      next: { ...next, rootRecoveryKeyFingerprint: OTHER_HASH },
    },
    "a skipped version": { previous, next: { ...next, version: 4 } },
    "the head's version": { previous, next: { ...next, version: 2 } },
    "another predecessor": {
      previous,
      next: { ...next, prevStateHash: OTHER_HASH },
    },
    "a chain with no state hash": {
      previous: { ...previous, stateHashes: [] },
      next,
    },
    "a signer the state adds": {
      previous,
      next: {
        ...next,
        signerDeviceId: tablet.deviceId,
        signerKeyFingerprint: tablet.signingKeyFingerprint,
      },
    },
    "a signer under another key": {
      previous,
      next: { ...next, signerKeyFingerprint: OTHER_HASH },
    },
    "a removed signer": {
      previous: revoked,
      next: {
        ...afterRevocation,
        signerDeviceId: phone.deviceId,
        signerKeyFingerprint: phone.signingKeyFingerprint,
      },
    },
  };
}

/** What a successor may do to the devices its chain has held. */
function deviceTransitions(parts: Parts): Transitions {
  const { previous, laptop, phone, tablet, signedAt, next } = parts;
  const { swapPhone, returning, rotated, afterRotation } = parts;
  return {
    "a held device under another signing key": {
      previous,
      next: {
        ...next,
        devices: swapPhone({ signingKeyFingerprint: OTHER_HASH }),
      },
    },
    "a held device under another encapsulation key": {
      previous,
      next: {
        ...next,
        devices: swapPhone({ encapsulationKeyFingerprint: OTHER_HASH }),
      },
    },
    "a held device added at another time": {
      previous,
      next: { ...next, devices: swapPhone({ addedAt: signedAt }) },
    },
    "an added device stamped with another time": {
      previous,
      next: {
        ...next,
        devices: [laptop, phone, { ...tablet, addedAt: phone.addedAt }],
      },
    },
    "a removed device's id returning": returning({ deviceId: phone.deviceId }),
    "a removed device's signing key returning": returning({
      signingKeyFingerprint: phone.signingKeyFingerprint,
    }),
    "a removed device's encapsulation key returning": returning({
      encapsulationKeyFingerprint: phone.encapsulationKeyFingerprint,
    }),
    "a new device after a revocation": returning({}),
    "an added device under an earlier user encryption key": {
      previous: rotated,
      next: {
        ...afterRotation,
        devices: [
          ...afterRotation.devices,
          {
            ...tablet,
            encapsulationKeyFingerprint:
              previous.head.userEncryptionKeyFingerprint,
            addedAt: afterRotation.signedAt,
          },
        ],
      },
    },
  };
}

/** How a successor may move the key epoch. */
function keyEpochTransitions(parts: Parts): Transitions {
  const { previous, laptop, phone, next, root, newEpoch } = parts;
  const { rotated, afterRotation, revoked, afterRevocation } = parts;
  return {
    "a removal without a new key epoch": {
      previous,
      next: { ...next, devices: [laptop] },
    },
    "a root removal without a new key epoch": {
      previous,
      next: { ...next, ...root, devices: [] },
    },
    "another key in the same epoch": {
      previous,
      next: { ...next, userEncryptionKeyFingerprint: OTHER_HASH },
    },
    "a new epoch under the same key": {
      previous,
      next: { ...next, ...newEpoch },
    },
    "a new epoch under a new key": {
      previous,
      next: { ...next, ...newEpoch, userEncryptionKeyFingerprint: OTHER_HASH },
    },
    "a removal under a new key epoch": {
      previous,
      next: {
        ...next,
        ...newEpoch,
        userEncryptionKeyFingerprint: OTHER_HASH,
        devices: [laptop],
      },
    },
    "a key epoch two ahead": {
      previous,
      next: {
        ...next,
        keyEpoch: 3,
        sealedUserKeyringHash: OTHER_HASH,
        userEncryptionKeyFingerprint: OTHER_HASH,
      },
    },
    "an earlier key epoch": {
      previous: rotated,
      next: {
        ...afterRotation,
        keyEpoch: 1,
        sealedUserKeyringHash: null,
        userEncryptionKeyFingerprint:
          previous.head.userEncryptionKeyFingerprint,
      },
    },
    "an earlier epoch's key in a new epoch": {
      previous: rotated,
      next: {
        ...afterRotation,
        keyEpoch: 3,
        userEncryptionKeyFingerprint:
          previous.head.userEncryptionKeyFingerprint,
      },
    },
    "a removed device's key as a new epoch's key": {
      previous: revoked,
      next: {
        ...afterRevocation,
        keyEpoch: 4,
        userEncryptionKeyFingerprint: phone.encapsulationKeyFingerprint,
      },
    },
  };
}

/** The lifetime limits, and the headroom they keep for the root identity. */
function limitTransitions(parts: Parts): Transitions {
  const { previous, laptop, phone, next, root } = parts;
  const { withHead, lifetime, deviceLifetime } = parts;
  return {
    "a device past the lifetime limit": { previous, next, retired: lifetime },
    "a root-added device past the lifetime limit": {
      previous,
      next: { ...next, ...root },
      retired: lifetime,
    },
    "no device added at the lifetime limit": {
      previous,
      next: { ...next, devices: [laptop, phone] },
      retired: lifetime,
    },
    "the last device the chain may hold": {
      previous,
      next: { ...next, ...root },
      retired: lifetime - 1,
    },
    "a device-added device in the root's headroom": {
      previous,
      next,
      retired: deviceLifetime,
    },
    "a root-added device in the root's headroom": {
      previous,
      next: { ...next, ...root },
      retired: deviceLifetime,
    },
    "the last device a device may add": {
      previous,
      next,
      retired: deviceLifetime - 1,
    },
    "a device-signed version in the root's headroom": {
      previous: withHead({
        version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
      }),
      next: {
        ...next,
        version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
      },
    },
    "a root-signed version in the root's headroom": {
      previous: withHead({
        version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
      }),
      next: {
        ...next,
        ...root,
        version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
      },
    },
    "a device-signed key epoch in the root's headroom": {
      previous: withHead({
        version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
        keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
      }),
      next: {
        ...next,
        version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
        keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
        userEncryptionKeyFingerprint: OTHER_HASH,
        sealedUserKeyringHash: OTHER_HASH,
      },
    },
  };
}

/** Every way a state may fail to follow a chain, and some that follow. */
function transitions(scene: UserDeviceVectorScene): Transitions {
  const parts = transitionParts(scene);
  return {
    ...successionTransitions(parts),
    ...deviceTransitions(parts),
    ...keyEpochTransitions(parts),
    ...limitTransitions(parts),
  };
}

export function transitionCases(
  scene: UserDeviceVectorScene,
): KeyingVectorCase[] {
  return Object.entries(transitions(scene)).flatMap(
    ([name, { previous, next, retired }]) => [
      {
        name: `${MISMATCH} of ${name}`,
        op: MISMATCH,
        args: { previous, next, ...(retired ? { retired } : {}) },
      },
      // The same refusal as a verifier words it: the state need not be signed
      // for a refusal that comes before its signature.
      {
        name: `${ADVANCE} of ${name}`,
        op: ADVANCE,
        args: {
          identity: scene.identity,
          progress: previous,
          link: {
            state: {
              ...next,
              signature: required(scene.forgedSignatures[0], "signature"),
            },
            addedDeviceKeys: [],
            userEncryptionPublicKey: null,
          },
          ...(retired ? { retired } : {}),
        },
      },
    ],
  );
}
