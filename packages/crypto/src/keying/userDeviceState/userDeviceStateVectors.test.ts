import { test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
} from "@tearleads/validators/util";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  computeUserDeviceStateHash,
  normalizeSignedUserDeviceState,
  normalizeUnsignedUserDeviceState,
} from "./userDeviceState";
import type { UnsignedUserDeviceState } from "./userDeviceStateTypes";
import {
  loadUserDeviceVectorScene,
  sceneCases,
  sceneOperation,
  type UserDeviceVectorScene,
} from "./userDeviceVectorScene.testFixtures";

const UNSIGNED = "normalizeUnsignedUserDeviceState";
const SIGNED = "normalizeSignedUserDeviceState";
const HASH = "computeUserDeviceStateHash";
const OTHER_HASH = "b".repeat(64);
const OTHER_ID = "123e4567-e89b-42d3-a456-426614174000";

function unsignedOf(
  state: UnsignedUserDeviceState & { readonly signature?: string },
): UnsignedUserDeviceState {
  const { signature: _signature, ...unsigned } = state;
  return unsigned;
}

/** A sealed field of `bytes` bytes, in canonical base64. */
function sealed(bytes: number): string {
  return bytesToBase64(new Uint8Array(bytes).fill(7));
}

/** What a sealed label or descriptor may be, and what it may not. */
const SEALED_FIELDS: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["the shortest sealed value", sealed(29)],
  ["the longest sealed value", sealed(156)],
  ["a value of only an IV and a tag", sealed(28)],
  ["a value one byte too long", sealed(157)],
  ["a string one character too long", `${sealed(156)}A`],
  ["plain base64", "bGFwdG9w"],
  ["spare bits set", `${"A".repeat(42)}B=`],
  ["no padding", sealed(29).replaceAll("=", "")],
  ["a space inside", `${sealed(30).slice(0, 8)} ${sealed(30).slice(8)}`],
  ["a newline at the end", `${sealed(30)}\n`],
  ["one character", "A"],
  ["five characters", "AAAAA"],
  ["padding in the middle", `AA=A${sealed(30)}`],
  ["three padding characters", `${sealed(30)}===`],
  ["only padding", "===="],
  ["only whitespace", " \t\n"],
  ["an empty string", ""],
  ["the URL alphabet", `${"A".repeat(43)}-_${sealed(30)}`],
  ["a letter outside Latin-1", `Ā${sealed(30)}`],
  ["a lone surrogate", `\ud800${sealed(30)}`],
  ["a number", 7],
  ["undefined", undefined],
  ["an object", {}],
];

function stateCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const states = [
    ...scene.bundles.map((bundle, index) => ({
      name: `state ${index + 1}`,
      state: bundle.link.state,
    })),
    ...Object.entries(scene.branches).map(([name, { bundle }]) => ({
      name: `the ${name} state`,
      state: bundle.link.state,
    })),
  ];
  return states.flatMap(({ name, state }) => [
    {
      name: `${UNSIGNED} of ${name}`,
      op: UNSIGNED,
      args: { state: unsignedOf(state) },
    },
    { name: `${SIGNED} of ${name}`, op: SIGNED, args: { state } },
    {
      name: `${HASH} of ${name}`,
      op: HASH,
      args: { state: unsignedOf(state) },
    },
  ]);
}

function refusalCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const signedState = scene.bundles[1]?.link.state;
  if (!signedState) throw new Error("missing state");
  const unsigned = unsignedOf(signedState);
  const [first, second] = unsigned.devices;
  if (!first || !second) throw new Error("missing device");
  const root = {
    signerKind: "root",
    signerDeviceId: null,
    signerKeyFingerprint: unsigned.rootSigningKeyFingerprint,
  };
  const cases: Record<string, unknown> = {
    "an extra key": { ...unsigned, extra: 1 },
    "a signed state": signedState,
    "another suite": { ...unsigned, suite: "v2" },
    "an uppercase user id": {
      ...unsigned,
      userId: unsigned.userId.toUpperCase(),
    },
    "version zero": { ...unsigned, version: 0 },
    "a version past the chain cap": {
      ...unsigned,
      version: MAX_USER_DEVICE_STATE_VERSION + 1,
    },
    "a key epoch past its version": {
      ...unsigned,
      keyEpoch: 3,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "a key epoch past the cap": {
      ...unsigned,
      ...root,
      version: MAX_USER_KEY_EPOCH + 1,
      keyEpoch: MAX_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "the last version and key epoch": {
      ...unsigned,
      ...root,
      version: MAX_USER_DEVICE_STATE_VERSION,
      keyEpoch: MAX_USER_KEY_EPOCH,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "the last device-signed version and key epoch": {
      ...unsigned,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "a device-signed version in the root's headroom": {
      ...unsigned,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
    },
    "a device-signed key epoch in the root's headroom": {
      ...unsigned,
      version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "a root-signed version in the root's headroom": {
      ...unsigned,
      ...root,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "a successor with no predecessor hash": {
      ...unsigned,
      prevStateHash: null,
    },
    "a genesis with a predecessor hash": { ...unsigned, version: 1 },
    "a keyring at key epoch 1": {
      ...unsigned,
      sealedUserKeyringHash: OTHER_HASH,
    },
    "no keyring past key epoch 1": { ...unsigned, keyEpoch: 2 },
    "an unsupported signer kind": { ...unsigned, signerKind: "server" },
    "a non-canonical timestamp": {
      ...unsigned,
      signedAt: "2026-01-01T00:00:00Z",
    },
    "a short hash": { ...unsigned, keyEnvelopesHash: "abc" },
    "a duplicate device": { ...unsigned, devices: [first, first] },
    "devices in another order": { ...unsigned, devices: [second, first] },
    "two devices sharing a signing key": {
      ...unsigned,
      devices: [
        first,
        { ...second, signingKeyFingerprint: first.signingKeyFingerprint },
      ],
      signerKeyFingerprint: first.signingKeyFingerprint,
    },
    "two devices sharing an encapsulation key": {
      ...unsigned,
      devices: [
        first,
        {
          ...second,
          encapsulationKeyFingerprint: first.encapsulationKeyFingerprint,
        },
      ],
    },
    "a device holding the root signing key": {
      ...unsigned,
      devices: [
        first,
        {
          ...second,
          signingKeyFingerprint: unsigned.rootSigningKeyFingerprint,
        },
      ],
    },
    "a device holding the recovery key": {
      ...unsigned,
      devices: [
        first,
        {
          ...second,
          encapsulationKeyFingerprint: unsigned.rootRecoveryKeyFingerprint,
        },
      ],
    },
    "a device holding the user encryption key": {
      ...unsigned,
      devices: [
        first,
        {
          ...second,
          encapsulationKeyFingerprint: unsigned.userEncryptionKeyFingerprint,
        },
      ],
    },
    "the recovery key as the user encryption key": {
      ...unsigned,
      userEncryptionKeyFingerprint: unsigned.rootRecoveryKeyFingerprint,
    },
    "a root signer": { ...unsigned, ...root },
    "a root signer under another key": {
      ...unsigned,
      ...root,
      signerKeyFingerprint: OTHER_HASH,
    },
    "a root signer naming a device": { ...unsigned, signerKind: "root" },
    "a device signer naming no device": { ...unsigned, signerDeviceId: null },
    "a device signer under the root key": {
      ...unsigned,
      signerKeyFingerprint: unsigned.rootSigningKeyFingerprint,
    },
    "a departing signer under a key no device holds": {
      ...unsigned,
      signerDeviceId: OTHER_ID,
      signerKeyFingerprint: OTHER_HASH,
    },
    "a departing signer under a remaining device's key": {
      ...unsigned,
      signerDeviceId: OTHER_ID,
      signerKeyFingerprint: second.signingKeyFingerprint,
    },
    "a device signer under another entry's key": {
      ...unsigned,
      signerKeyFingerprint: OTHER_HASH,
    },
    "a signer device id that is no UUID": {
      ...unsigned,
      signerDeviceId: "laptop",
    },
    "too many devices": {
      ...unsigned,
      devices: Array.from({ length: MAX_USER_DEVICES + 1 }, () => first),
    },
    "devices that are no array": {
      ...unsigned,
      devices: { 0: first, length: 1 },
    },
    "no devices": { ...unsigned, ...root, devices: [] },
    "two refusals in two devices": {
      ...unsigned,
      devices: [
        { ...first, addedAt: "soon" },
        { ...second, deviceId: "phone" },
      ],
    },
  };
  return Object.entries(cases).flatMap(([name, state]) => [
    { name: `${UNSIGNED} of ${name}`, op: UNSIGNED, args: { state } },
    {
      name: `${SIGNED} of ${name}`,
      op: SIGNED,
      args: { state: { ...(state as object), signature: "c2ln" } },
    },
  ]);
}

function probeCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const emptied = scene.branches.emptied.bundle.link.state;
  const paired = scene.bundles[0]?.link.state;
  const [device] = paired?.devices ?? [];
  if (!paired || !device) throw new Error("missing state");
  const base = unsignedOf(paired);
  const deviceProbes = fieldProbeCases(UNSIGNED, "device", { ...device }).map(
    (probe) => {
      const { device: probed } = probe.args;
      return {
        ...probe,
        name: probe.name.replace(" with ", " with a device's "),
        args: { state: { ...base, devices: [probed] } },
      };
    },
  );
  const sealedCases = (
    ["encryptedLabel", "encryptedDescriptor"] as const
  ).flatMap((field) =>
    SEALED_FIELDS.map(([name, value]) => ({
      name: `${UNSIGNED} with ${field} ${name}`,
      op: UNSIGNED,
      args: { state: { ...base, devices: [{ ...device, [field]: value }] } },
    })),
  );
  return [
    ...fieldProbeCases(UNSIGNED, "state", { ...unsignedOf(emptied) }),
    ...deviceProbes,
    ...sealedCases,
    ...fieldProbeCases(SIGNED, "state", { ...emptied }).filter(({ name }) =>
      name.includes(" with signature "),
    ),
    ...fieldProbeCases(HASH, "state", { ...unsignedOf(emptied) }).filter(
      ({ name }) => name.endsWith(" null") || name.endsWith(" a hash"),
    ),
    {
      name: `${SIGNED} of an unsigned state`,
      op: SIGNED,
      args: { state: unsignedOf(emptied) },
    },
    {
      name: `${SIGNED} with a signature of a lone surrogate`,
      op: SIGNED,
      args: { state: { ...emptied, signature: "\ud800" } },
    },
    { name: `${UNSIGNED} of no state`, op: UNSIGNED, args: { state: null } },
    { name: `${SIGNED} of an array`, op: SIGNED, args: { state: [] } },
  ];
}

test("user device states normalize and hash as their recorded vectors say", async () => {
  const scene = await loadUserDeviceVectorScene();
  await expectKeyingVectorFile(
    "device/state.jsonl",
    [
      "normalizeUnsignedUserDeviceState, normalizeSignedUserDeviceState, and",
      "computeUserDeviceStateHash, over the states of device/scene.jsonl.",
      "Recorded from packages/crypto/src/keying/userDeviceState/userDeviceState.ts",
      "at 30a318fc7, before the core replaced it, under Bun 1.4.3.",
    ],
    sceneCases([
      ...stateCases(scene),
      ...refusalCases(scene),
      ...probeCases(scene),
    ]),
    {
      [UNSIGNED]: sceneOperation((args: { state: unknown }) =>
        normalizeUnsignedUserDeviceState(args.state),
      ),
      [SIGNED]: sceneOperation((args: { state: unknown }) =>
        normalizeSignedUserDeviceState(args.state),
      ),
      [HASH]: sceneOperation((args: { state: UnsignedUserDeviceState }) =>
        computeUserDeviceStateHash(args.state),
      ),
    },
  );
});
