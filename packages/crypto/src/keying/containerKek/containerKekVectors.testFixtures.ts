import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  grant,
  groupHead,
  hash,
  KEY_1,
  KEY_2,
  policyOf,
  rootState,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { computeContainerKeyEpochHash } from "./containerKek";
import { computeContainerKekPublicCommitment } from "./containerKekMaterial";
import type { ContainerKeyEpoch } from "./containerKekTypes";

/*
 * The scenes the container KEK vectors are set in: a root that `alice`
 * holds, a child of it that a group also holds, a root that granted `bob`
 * after its key epoch began, and a child pinned to an epoch its parent has
 * since left. Nothing here is signed: a verified value is handed to a
 * verifier as a plain object of the fields it reads.
 */

export type Scene = Record<string, unknown>;
export type NamedScene = readonly [string, Scene];
/** A container's state, as far as these scenes read it themselves. */
type State = Scene & {
  readonly containerId?: unknown;
  readonly containerKeyEpochId?: unknown;
  readonly eventHash?: unknown;
  readonly previousManifestHash?: unknown;
};

export const ROOT_ID = "container-root";
export const CHILD_ID = "container-child";

const commitment = (
  containerId: string,
  keyEpoch: number,
  containerKeyPublicKey: string,
) =>
  computeContainerKekPublicCommitment({
    containerId,
    keyEpoch,
    containerKeyPublicKey,
  });

/** The root's first and second key epochs, and the child's first. */
export const ROOT_EPOCH_1 = await commitment(ROOT_ID, 1, KEY_1);
export const ROOT_EPOCH_2 = await commitment(ROOT_ID, 2, KEY_2);
export const CHILD_EPOCH_1 = await commitment(CHILD_ID, 1, KEY_2);

/** `KEY_1` with a coefficient no ML-KEM-1024 key has. */
export const KEY_OUT_OF_RANGE = (() => {
  const bytes = base64ToBytes(KEY_1);
  bytes.fill(0xff, 0, 3);
  return bytesToBase64(bytes);
})();

/** A verified manifest of `state`, made by an event of `eventType`. */
export const manifestOf = (
  state: State,
  byte: string,
  eventType = "container.create",
  dependencyManifestHashes: readonly unknown[] = [],
) => ({
  manifestHash: hash(byte),
  manifest: { previousManifestHash: state.previousManifestHash },
  state,
  event: {
    eventHash: state.eventHash,
    event: { eventType, dependencyManifestHashes },
  },
});
export type SceneManifest = ReturnType<typeof manifestOf>;

/** The key a user holds at the head a container cites for them. */
export const userKeyOf = (head: ReturnType<typeof userHead>) => ({
  userId: head.userId,
  userDeviceStateHash: head.userDeviceStateHash,
  userKeyEpoch: head.userKeyEpoch,
  recipientKeyEpochId: `user:${head.userId}:${head.userKeyEpoch}:${head.userDeviceStateHash}`,
  recipientKeyFingerprint: head.keyFingerprint,
});

export const ALICE = userHead("alice");
const BOB = userHead("bob", {
  userDeviceStateHash: hash("b0"),
  keyFingerprint: hash("b1"),
});
export const ALICE_KEY = userKeyOf(ALICE);
export const BOB_KEY = userKeyOf(BOB);
export const GROUP = groupHead("group-1");
export const GROUP_POLICY = policyOf(GROUP, ["carol"]);
export const GROUP_EPOCH_ID = `group:group-1:${GROUP.keyEpoch}:${GROUP.stateHash}`;

/** A key wrap as it is served: to a recipient, made at a manifest. */
export const wrapOf = (
  containerKeyEpochId: unknown,
  recipient: readonly [kind: unknown, id: unknown, epochId: unknown],
  recipientKeyFingerprint: unknown,
  wrapManifestHash: unknown,
) => ({
  containerKeyEpochId,
  recipientKind: recipient[0],
  recipientId: recipient[1],
  recipientKeyEpochId: recipient[2],
  recipientKeyFingerprint,
  kemCipherText: `kem:${recipient[1]}`,
  wrappedKey: `wrapped:${recipient[1]}`,
  wrapManifestHash,
});

export const userWrap = (
  epochId: unknown,
  key: ReturnType<typeof userKeyOf>,
  manifest: SceneManifest,
) =>
  wrapOf(
    epochId,
    ["user", key.userId, key.recipientKeyEpochId],
    key.recipientKeyFingerprint,
    manifest.manifestHash,
  );

/** The key epoch `manifest` began, as its container serves it. */
export const epochOf = (
  manifest: SceneManifest,
  fields: Scene = {},
): Scene => ({
  id: manifest.state.containerKeyEpochId,
  containerId: manifest.state.containerId,
  keyEpoch: 1,
  accessManifestHash: manifest.manifestHash,
  parentContainerKeyEpochId: null,
  createdByEventHash: manifest.event.eventHash,
  createdByManifestHash: manifest.manifestHash,
  ...fields,
});

// --- A root that alice holds ---

export const rootKeyed = {
  ...rootState,
  containerKeyEpochId: ROOT_EPOCH_1,
  containerKeyPublicKey: KEY_1,
  directGrants: [grant("user", "alice")],
  referencedUserDeviceHeads: [ALICE],
};
export const ROOT = manifestOf(rootKeyed, "a1");
export const ROOT_KEY_EPOCH = epochOf(ROOT);
export const ROOT_WRAP = userWrap(ROOT_EPOCH_1, ALICE_KEY, ROOT);

/** The root's key state, verified. */
export const rootScene: Scene = {
  containerManifest: ROOT,
  keyEpoch: ROOT_KEY_EPOCH,
  userRecipientKeys: [ALICE_KEY],
  wraps: [ROOT_WRAP],
};

/** The root's verified key state, as its child binds it. */
export const ROOT_KEK = {
  containerId: ROOT_ID,
  accessManifestHash: ROOT.manifestHash,
  containerKeyEpochId: ROOT_EPOCH_1,
  containerKeyEpoch: 1,
  keyEpochHash: await computeContainerKeyEpochHash(
    ROOT_KEY_EPOCH as unknown as ContainerKeyEpoch,
  ),
};

// --- A child of the root, which alice and a group hold ---

const childKeyed = {
  ...rootState,
  containerId: CHILD_ID,
  eventHash: hash("e3"),
  parentContainerId: ROOT_ID,
  parentManifestHash: ROOT.manifestHash,
  metadataDocumentId: "document-child",
  containerKeyEpochId: CHILD_EPOCH_1,
  containerKeyPublicKey: KEY_2,
  directGrants: [grant("user", "alice"), grant("group", "group-1", "write")],
  referencedPrincipalHeads: [GROUP],
  referencedUserDeviceHeads: [ALICE],
};
export const childManifest = (fields: Scene = {}, byte = "a2") =>
  manifestOf({ ...childKeyed, ...fields }, byte, "container.create", [
    ROOT.manifestHash,
  ]);
export const CHILD = childManifest();
export const CHILD_KEY_EPOCH = epochOf(CHILD, {
  parentContainerKeyEpochId: ROOT_EPOCH_1,
});
export const GROUP_WRAP = wrapOf(
  CHILD_EPOCH_1,
  ["group", "group-1", GROUP_EPOCH_ID],
  GROUP.keyFingerprint,
  CHILD.manifestHash,
);
export const PARENT_WRAP = wrapOf(
  CHILD_EPOCH_1,
  ["container", ROOT_ID, ROOT_EPOCH_1],
  ROOT_KEK.keyEpochHash,
  CHILD.manifestHash,
);
export const CHILD_WRAPS = [
  userWrap(CHILD_EPOCH_1, ALICE_KEY, CHILD),
  GROUP_WRAP,
  PARENT_WRAP,
];

export const childScene: Scene = {
  containerManifest: CHILD,
  keyEpoch: CHILD_KEY_EPOCH,
  parentKekState: ROOT_KEK,
  parentManifestHistory: [ROOT],
  principalPolicies: [GROUP_POLICY],
  userRecipientKeys: [ALICE_KEY],
  wraps: CHILD_WRAPS,
};

// --- A root that granted bob after its key epoch began ---

export const grantedState = {
  ...rootKeyed,
  epoch: 2,
  previousManifestHash: ROOT.manifestHash,
  eventHash: hash("e2"),
  directGrants: [grant("user", "alice"), grant("user", "bob", "write")],
  referencedUserDeviceHeads: [ALICE, BOB],
};
export const GRANTED = manifestOf(grantedState, "a3", "container.grant");
export const BOB_WRAP = userWrap(ROOT_EPOCH_1, BOB_KEY, GRANTED);

export const grantedScene: Scene = {
  containerManifest: GRANTED,
  containerManifestHistory: [ROOT],
  keyEpoch: ROOT_KEY_EPOCH,
  userRecipientKeys: [ALICE_KEY, BOB_KEY],
  wraps: [ROOT_WRAP, BOB_WRAP],
};

// --- A child pinned to an epoch its parent has since left ---

export const rekeyedState = {
  ...rootKeyed,
  epoch: 2,
  previousManifestHash: ROOT.manifestHash,
  eventHash: hash("e4"),
  containerKeyEpochId: ROOT_EPOCH_2,
  containerKeyPublicKey: KEY_2,
};
export const REKEYED = manifestOf(rekeyedState, "a4", "container.rekey");
/** The root's key state after its rekey. */
export const REKEYED_KEK = {
  ...ROOT_KEK,
  accessManifestHash: REKEYED.manifestHash,
  containerKeyEpochId: ROOT_EPOCH_2,
  containerKeyEpoch: 2,
  keyEpochHash: hash("f2"),
};

export const pinnedScene: Scene = {
  ...childScene,
  allowHistoricalParentEpoch: true,
  parentKekState: REKEYED_KEK,
  parentManifestHistory: [ROOT, REKEYED],
};
