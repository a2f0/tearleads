import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
} from "@tearleads/validators/util";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import type {
  SealedUserKeyring,
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
} from "./userDeviceStateTypes";
import type { UserDeviceVectorScene } from "./userDeviceVectorScene.testFixtures";

export const ENVELOPES = "normalizeUserKeyEnvelopes";
export const ENVELOPES_HASH = "computeUserKeyEnvelopesHash";
export const ENVELOPES_MATCH = "assertUserKeyEnvelopesMatchState";
export const KEYRING = "normalizeSealedUserKeyring";
export const KEYRING_HASH = "computeSealedUserKeyringHash";
export const HEAD_ARTIFACTS = "verifyUserDeviceHeadArtifacts";
export const BUNDLE = "verifyUserDeviceStateBundle";
export const NORMALIZE_BUNDLE = "normalizeUserDeviceStateBundle";

const OTHER_ID = "123e4567-e89b-42d3-a456-426614174000";

function required<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) {
    throw new Error(`the scene has no ${name}`);
  }
  return value;
}

/** The hashes the cases need of artifacts no state of the scene signs. */
export interface ArtifactHashes {
  /** Of the last bundle's envelopes without the first. */
  readonly partialEnvelopes: string;
  /** Of the rotation's keyring, which the last state does not sign. */
  readonly earlierKeyring: string;
}

function parts(scene: UserDeviceVectorScene) {
  const bundle = (index: number) => required(scene.bundles[index], "bundle");
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const last = bundle(4);
  const [first, recovery] = [
    required(last.keyEnvelopes[0], "envelope"),
    required(last.keyEnvelopes.at(-1), "envelope"),
  ];
  return {
    bundle,
    progress,
    last,
    first,
    second: required(last.keyEnvelopes[1], "envelope"),
    recovery,
    keyring: required(last.sealedUserKeyring, "keyring"),
    earlierKeyring: required(bundle(2).sealedUserKeyring, "keyring"),
  };
}

function envelopeSets(scene: UserDeviceVectorScene): Record<string, unknown> {
  const { last, first, second, recovery } = parts(scene);
  const [forgedWrappedKey] = scene.forgedWrappedKeys;
  return {
    "a state's envelopes": last.keyEnvelopes,
    "envelopes in another order": [...last.keyEnvelopes].reverse(),
    "only the recovery envelope": [recovery],
    "an object": {},
    "no envelopes": [],
    "envelopes without the recovery envelope": [first, second],
    "one device envelope twice": [first, first, recovery],
    "the recovery envelope twice": [first, recovery, recovery],
    "an envelope for a group": [{ ...first, recipientKind: "group" }, recovery],
    "a device envelope naming no device": [
      { ...first, deviceId: null },
      recovery,
    ],
    "a recovery envelope naming a device": [
      first,
      { ...recovery, deviceId: first.deviceId },
    ],
    "a device envelope for a device id that is no UUID": [
      { ...first, deviceId: "laptop" },
      recovery,
    ],
    "a wrapped key as long as a KEM ciphertext": [
      { ...first, wrappedKey: first.kemCipherText },
      recovery,
    ],
    "a KEM ciphertext as long as a wrapped key": [
      { ...first, kemCipherText: first.wrappedKey },
      recovery,
    ],
    "a wrapped key with spare bits": [
      { ...first, wrappedKey: `${first.wrappedKey.slice(0, -1)}B` },
      recovery,
    ],
    "a wrapped key and a newline": [
      { ...first, wrappedKey: `${first.wrappedKey}\n` },
      recovery,
    ],
    "a wrapped key with its last byte changed": [
      { ...first, wrappedKey: forgedWrappedKey },
      second,
      recovery,
    ],
    "an envelope with an extra key": [{ ...first, extra: 1 }, recovery],
    "an envelope that is no object": [first, null, recovery],
    "too many envelopes": Array.from(
      { length: MAX_USER_DEVICES + 2 },
      () => recovery,
    ),
    "as many envelopes as there may be": [
      ...Array.from({ length: MAX_USER_DEVICES }, (_, index) => ({
        ...first,
        deviceId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
      })),
      recovery,
    ],
    "two refusals in two envelopes": [
      { ...first, recipientKeyFingerprint: "abc" },
      { ...recovery, recipientKind: "group" },
    ],
  };
}

function keyrings(scene: UserDeviceVectorScene): Record<string, unknown> {
  const { keyring, earlierKeyring } = parts(scene);
  return {
    "a state's keyring": keyring,
    "an earlier state's keyring": earlierKeyring,
    "a keyring of version 2": { ...keyring, version: 2 },
    "a keyring under another suite": { ...keyring, sealingSuite: "v2" },
    "a keyring at key epoch 1": { ...keyring, keyEpoch: 1 },
    "a keyring past the last key epoch": {
      ...keyring,
      keyEpoch: MAX_USER_KEY_EPOCH + 1,
    },
    "a keyring sealed for one epoch fewer": { ...keyring, keyEpoch: 2 },
    "a keyring sealed for one epoch more": { ...keyring, keyEpoch: 4 },
    "a keyring of four earlier epochs": {
      ...keyring,
      keyEpoch: 5,
      sealed: bytesToBase64(new Uint8Array(8 + 4 * 64 + 16).fill(7)),
    },
    "a keyring at the last key epoch that is too short": {
      ...keyring,
      keyEpoch: MAX_USER_KEY_EPOCH,
    },
    "a keyring for a user id that is no UUID": { ...keyring, userId: "user" },
    "a keyring with a short IV": { ...keyring, iv: "AAAA" },
    "a keyring whose sealed bytes have spare bits": {
      ...earlierKeyring,
      sealed: `${earlierKeyring.sealed.slice(0, -2)}B=`,
    },
    "a keyring whose sealed bytes end in a newline": {
      ...keyring,
      sealed: `${keyring.sealed.slice(0, -1)}\n`,
    },
    "a keyring with an extra key": { ...keyring, extra: 1 },
    "no keyring": null,
    "an array": [],
  };
}

function named(
  op: string,
  argument: string,
  values: Record<string, unknown>,
): KeyingVectorCase[] {
  return Object.entries(values).map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: { [argument]: value },
  }));
}

function headArtifactCases(
  scene: UserDeviceVectorScene,
  hashes: ArtifactHashes,
): KeyingVectorCase[] {
  const { progress, last, bundle, keyring, earlierKeyring } = parts(scene);
  const head = progress(4);
  const withHead = (
    change: Partial<UnsignedUserDeviceState>,
  ): UserDeviceChainProgress => ({
    ...head,
    head: { ...head.head, ...change },
  });
  const cases: Record<
    string,
    { progress: unknown; keyEnvelopes: unknown; sealedUserKeyring: unknown }
  > = {
    "the head's artifacts": {
      progress: head,
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "a head at key epoch 1": {
      progress: progress(1),
      keyEnvelopes: bundle(1).keyEnvelopes,
      sealedUserKeyring: null,
    },
    "envelopes in another order": {
      progress: head,
      keyEnvelopes: [...last.keyEnvelopes].reverse(),
      sealedUserKeyring: keyring,
    },
    "another state's envelopes": {
      progress: head,
      keyEnvelopes: bundle(3).keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "envelopes that are no array and no keyring": {
      progress: head,
      keyEnvelopes: {},
      sealedUserKeyring: null,
    },
    "signed envelopes that leave a device out": {
      progress: withHead({ keyEnvelopesHash: hashes.partialEnvelopes }),
      keyEnvelopes: last.keyEnvelopes.slice(1),
      sealedUserKeyring: keyring,
    },
    "envelopes for a state with another recovery key": {
      progress: withHead({ rootRecoveryKeyFingerprint: "c".repeat(64) }),
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "no keyring past key epoch 1": {
      progress: head,
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: null,
    },
    "a keyring at key epoch 1": {
      progress: progress(1),
      keyEnvelopes: bundle(1).keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "a keyring that is undefined": {
      progress: head,
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: undefined,
    },
    "another state's keyring": {
      progress: head,
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: earlierKeyring,
    },
    "a signed keyring of an earlier epoch": {
      progress: withHead({ sealedUserKeyringHash: hashes.earlierKeyring }),
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: earlierKeyring,
    },
    "a keyring for a state of another user": {
      progress: withHead({ userId: OTHER_ID }),
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "a keyring for a state under another user key": {
      progress: withHead({ userEncryptionKeyFingerprint: "c".repeat(64) }),
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: keyring,
    },
    "a keyring that is no keyring": {
      progress: head,
      keyEnvelopes: last.keyEnvelopes,
      sealedUserKeyring: { ...(keyring as SealedUserKeyring), version: 2 },
    },
  };
  return Object.entries(cases).map(([name, args]) => ({
    name: `${HEAD_ARTIFACTS} of ${name}`,
    op: HEAD_ARTIFACTS,
    args,
  }));
}

export function artifactCases(
  scene: UserDeviceVectorScene,
  hashes: ArtifactHashes,
): KeyingVectorCase[] {
  const { progress, last, first, recovery, keyring } = parts(scene);
  const sets = envelopeSets(scene);
  const rings = keyrings(scene);
  const state = progress(4).head;
  const matches: Record<string, { state: unknown; value: unknown }> = {
    "the head's envelopes": { state, value: last.keyEnvelopes },
    "envelopes without the first": { state, value: last.keyEnvelopes.slice(1) },
    "signed envelopes without the first": {
      state: { ...state, keyEnvelopesHash: hashes.partialEnvelopes },
      value: last.keyEnvelopes.slice(1),
    },
    "envelopes that are no array": { state, value: null },
  };
  return [
    ...named(ENVELOPES, "value", sets),
    ...named(ENVELOPES_HASH, "value", {
      "a state's envelopes": last.keyEnvelopes,
      "envelopes in another order": [...last.keyEnvelopes].reverse(),
      "an object": {},
    }),
    ...fieldProbeCases(ENVELOPES, "envelope", { ...first }).map((probe) => {
      const { envelope } = probe.args;
      return { ...probe, args: { value: [envelope, recovery] } };
    }),
    ...Object.entries(matches).map(([name, args]) => ({
      name: `${ENVELOPES_MATCH} of ${name}`,
      op: ENVELOPES_MATCH,
      args,
    })),
    ...named(KEYRING, "value", rings),
    ...named(KEYRING_HASH, "value", {
      "a state's keyring": keyring,
      "no keyring": null,
    }),
    ...fieldProbeCases(KEYRING, "value", { ...keyring }),
    ...headArtifactCases(scene, hashes),
  ];
}
function verifiedBundleCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const { bundle, progress, last } = parts(scene);
  const verify = (
    name: string,
    held: UserDeviceChainProgress | null,
    given: unknown,
    identity: unknown = scene.identity,
  ): KeyingVectorCase => ({
    name: `${BUNDLE} of ${name}`,
    op: BUNDLE,
    args: { identity, progress: held, bundle: given },
  });
  const forgedLink = {
    ...last.link,
    state: {
      ...last.link.state,
      signature: required(scene.forgedSignatures[4], "signature"),
    },
  };
  const paired = bundle(1);
  return [
    ...scene.bundles.map((given, index) =>
      verify(
        `bundle ${index + 1}`,
        index === 0 ? null : progress(index - 1),
        given,
      ),
    ),
    ...Object.entries(scene.branches).map(([name, { after, bundle: given }]) =>
      verify(`the ${name} bundle`, progress(after), given),
    ),
    verify("a bundle with an extra key", progress(3), { ...last, extra: true }),
    verify("a bundle that is no object", progress(3), [last]),
    verify(
      "a bundle under another root",
      progress(3),
      last,
      scene.otherIdentity,
    ),
    verify("a bundle without its first envelope", progress(3), {
      ...last,
      keyEnvelopes: last.keyEnvelopes.slice(1),
    }),
    verify("a bundle without its keyring", progress(3), {
      ...last,
      sealedUserKeyring: null,
    }),
    verify("a bundle with another state's keyring", progress(3), {
      ...last,
      sealedUserKeyring: bundle(2).sealedUserKeyring,
    }),
    verify("a keyring at key epoch 1", progress(0), {
      ...paired,
      sealedUserKeyring: last.sealedUserKeyring,
    }),
    verify("a forged signature", progress(3), { ...last, link: forgedLink }),
    verify("a forged signature and no keyring", progress(3), {
      ...last,
      link: forgedLink,
      sealedUserKeyring: null,
    }),
    verify("a link that does not follow and no keyring", progress(2), {
      ...last,
      sealedUserKeyring: null,
    }),
    verify("an extra key and a link that is no link", progress(3), {
      ...last,
      link: null,
      extra: true,
    }),
    ...fieldProbeCases(BUNDLE, "bundle", { ...last }).map((probe) => ({
      ...probe,
      args: { identity: scene.identity, progress: progress(3), ...probe.args },
    })),
  ];
}

function normalizedBundleCases(
  scene: UserDeviceVectorScene,
): KeyingVectorCase[] {
  const { bundle, last } = parts(scene);
  const normalize = (name: string, given: unknown): KeyingVectorCase => ({
    name: `${NORMALIZE_BUNDLE} of ${name}`,
    op: NORMALIZE_BUNDLE,
    args: { bundle: given },
  });
  const paired = bundle(1);
  const [phoneKeys] = paired.link.addedDeviceKeys;
  const two = scene.branches.pairTwo.bundle;
  return [
    ...scene.bundles.map((given, index) =>
      normalize(`bundle ${index + 1}`, given),
    ),
    normalize("the pairTwo bundle", two),
    normalize("a bundle with its arrays in another order", {
      ...two,
      link: {
        ...two.link,
        addedDeviceKeys: [...two.link.addedDeviceKeys].reverse(),
      },
      keyEnvelopes: [...two.keyEnvelopes].reverse(),
    } satisfies UserDeviceStateBundle),
    normalize("a bundle whose added keys are no keys", {
      ...paired,
      link: {
        ...paired.link,
        addedDeviceKeys: [
          { ...phoneKeys, signingPublicKey: 7, encapsulationPublicKey: null },
        ],
        userEncryptionPublicKey: { not: "a key" },
      },
    }),
    normalize("a bundle whose added key is undefined", {
      ...paired,
      link: {
        ...paired.link,
        addedDeviceKeys: [{ ...phoneKeys, signingPublicKey: undefined }],
      },
    }),
    normalize("a bundle with an extra key", { ...last, extra: true }),
    normalize("a bundle without its recovery envelope", {
      ...last,
      keyEnvelopes: last.keyEnvelopes.slice(0, -1),
    }),
    normalize("a bundle with a keyring of version 2", {
      ...last,
      sealedUserKeyring: { ...last.sealedUserKeyring, version: 2 },
    }),
    normalize("a bundle that is no object", null),
    ...fieldProbeCases(NORMALIZE_BUNDLE, "bundle", { ...last }),
    ...fieldProbeCases(NORMALIZE_BUNDLE, "link", { ...paired.link }).map(
      (probe) => {
        const { link } = probe.args;
        return {
          ...probe,
          name: probe.name.replace(" with ", " with a link's "),
          args: { bundle: { ...paired, link } },
        };
      },
    ),
  ];
}

export function bundleCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  return [...verifiedBundleCases(scene), ...normalizedBundleCases(scene)];
}
