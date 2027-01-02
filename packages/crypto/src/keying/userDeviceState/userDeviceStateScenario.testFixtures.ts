import { bytesToBase64 } from "@tearleads/encoding";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  type KeyingVectorOperations,
} from "../core/keyingVectors.testFixtures";
import { KeyingVerificationError } from "../core/verificationError";
import { verifyUserDeviceChain } from "./userDeviceChain";
import {
  normalizeUnsignedUserDeviceState,
  signUserDeviceState,
} from "./userDeviceState";
import { createRotatedUserDeviceChain } from "./userDeviceState.testFixtures";
import type {
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
} from "./userDeviceStateTypes";
import {
  loadUserDeviceVectorScene,
  sceneCases,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";

export type DeviceEncryptedField = "encryptedDescriptor" | "encryptedLabel";

export function deviceEncryptedFieldOf(
  progress: UserDeviceChainProgress,
  deviceId: string,
  field: DeviceEncryptedField,
): string {
  return (
    progress.head.devices.find((device) => device.deviceId === deviceId)?.[
      field
    ] ?? ""
  );
}

/**
 * Overwrites `laptop`'s encrypted label or descriptor with unreadable random
 * bytes authored by `phone`, advances the chain, and then revokes `phone`.
 */
export async function defaceDeviceFieldAndRevokeWriter(
  field: DeviceEncryptedField,
) {
  const { chain, laptop, phone, rotated } =
    await createRotatedUserDeviceChain();
  const { head } = rotated.progress;
  const garbage = bytesToBase64(crypto.getRandomValues(new Uint8Array(40)));
  const defaced = await signUserDeviceState(
    {
      ...head,
      version: head.version + 1,
      prevStateHash: rotated.progress.stateHashes.at(-1) ?? null,
      devices: head.devices.map((device) =>
        device.deviceId === laptop.deviceId
          ? { ...device, [field]: garbage }
          : device,
      ),
      signerDeviceId: phone.deviceId,
      signerKeyFingerprint:
        head.devices.find((device) => device.deviceId === phone.deviceId)
          ?.signingKeyFingerprint ?? "",
    },
    phone.signingKeyPair.signingPrivateKey,
  );
  const accepted = await verifyUserDeviceChain({
    identity: chain.identity,
    progress: rotated.progress,
    links: [
      {
        state: defaced,
        addedDeviceKeys: [],
        userEncryptionPublicKey: null,
      },
    ],
  });
  if (!accepted.ok) throw accepted.error;
  chain.progress = accepted.value;
  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  return { chain, laptop, phone, revoked };
}

export function normalizeUnsignedStateRefusalCode(value: unknown): string {
  try {
    normalizeUnsignedUserDeviceState(value);
  } catch (error) {
    if (error instanceof KeyingVerificationError) return error.code;
    throw error;
  }
  return "accepted";
}

export function asRootSignedState(
  state: UnsignedUserDeviceState,
): UnsignedUserDeviceState {
  return {
    ...state,
    signerKind: "root",
    signerDeviceId: null,
    signerKeyFingerprint: state.rootSigningKeyFingerprint,
  };
}

export function createRetiredDevicesFixture(
  template: UserDeviceChainProgress["devices"][number],
  count: number,
  signingPrefix = "",
  encapsulationPrefix = "",
): UserDeviceChainProgress["devices"][number][] {
  const signingPad = 64 - signingPrefix.length;
  const encapsulationPad = 64 - encapsulationPrefix.length;
  return Array.from({ length: count }, (_, index) => ({
    ...template,
    deviceId: crypto.randomUUID(),
    signingKeyFingerprint: `${signingPrefix}${index.toString(16).padStart(signingPad, "0")}`,
    encapsulationKeyFingerprint: `${encapsulationPrefix}${index.toString(16).padStart(encapsulationPad, encapsulationPrefix ? "0" : "1")}`,
    removedVersion: 1,
  }));
}

export function createHeadroomStateHashes(
  length: number,
  lastHash: string,
  prefix: string,
): string[] {
  return Array.from({ length }, (_, index) =>
    index === length - 1
      ? lastHash
      : `${prefix}${index.toString(16).padStart(64 - prefix.length, "0")}`,
  );
}

export async function createRotatedDeviceFieldScenario(
  field: DeviceEncryptedField,
) {
  const { chain, laptop, previous, rotated } =
    await createRotatedUserDeviceChain();
  return {
    chain,
    laptop,
    previous,
    rotated,
    previousValue: deviceEncryptedFieldOf(previous, laptop.deviceId, field),
    rotatedValue: deviceEncryptedFieldOf(
      rotated.progress,
      laptop.deviceId,
      field,
    ),
    secretForEpoch: (epoch: number) =>
      chain.secrets[epoch - 1] ?? new Uint8Array(),
  };
}

export async function expectUserDeviceSceneVectors(
  file: string,
  header: readonly string[],
  builders: readonly ((
    scene: UserDeviceVectorScene,
  ) => readonly KeyingVectorCase[])[],
  operations: KeyingVectorOperations,
  options?: Parameters<typeof expectKeyingVectorFile>[4],
): Promise<void> {
  const scene = await loadUserDeviceVectorScene();
  await expectKeyingVectorFile(
    file,
    header,
    sceneCases(builders.flatMap((build) => build(scene))),
    operations,
    options,
  );
}
