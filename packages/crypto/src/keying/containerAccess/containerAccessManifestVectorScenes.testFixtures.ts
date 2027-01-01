import { computeAccessManifestHash } from "../access/accessEvent";
import type { AccessManifest } from "../access/accessManifestTypes";
import { deriveContainerAccessManifest } from "./containerAccess";
import type { ContainerAccessManifestState } from "./containerAccessTypes";
import {
  grant,
  groupHead,
  hash,
  KEY_1,
  KEY_2,
  ORGANIZATION,
  policyOf,
  rootState,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

/*
 * The scenes the container access manifest vectors are set in: a root that
 * `alice` administers, a child of it, and the events that change them.
 */

export type Scene = Record<string, unknown>;
export type NamedScene = readonly [string, Scene];

export const ROOT = verified(rootState, "a1");

export const childState = {
  ...rootState,
  containerId: "container-child",
  epoch: 2,
  previousManifestHash: hash("b2"),
  eventHash: hash("e3"),
  parentContainerId: rootState.containerId,
  parentManifestHash: ROOT.manifestHash,
  metadataDocumentId: "document-child",
  directGrants: [grant("user", "alice"), grant("user", "bob", "write")],
  referencedUserDeviceHeads: [userHead("alice"), userHead("bob")],
};
export const CHILD = verified(childState, "a2");

export const GROUP = groupHead("group-1");
const groupRootState = {
  ...rootState,
  directGrants: [grant("group", "group-1")],
  referencedPrincipalHeads: [GROUP],
  referencedUserDeviceHeads: [],
};
export const GROUP_ROOT = verified(groupRootState, "a3");
export const ALICE_POLICY = policyOf(GROUP, ["alice"]);

export const noKey = { containerKeyEpochId: null, containerKeyPublicKey: null };
export const key1 = {
  containerKeyEpochId: "key-epoch-1",
  containerKeyPublicKey: KEY_1,
};
export const key2 = {
  containerKeyEpochId: "key-epoch-2",
  containerKeyPublicKey: KEY_2,
};
export const rotation = {
  keyringHash: hash("d1"),
  predecessorBridgeHash: hash("d2"),
};

export const EVENT_HASH = hash("e9");

/** A verified event of `body` on the root, signed by `alice`. */
export const eventOf = (body: Scene, fields: Scene = {}) => {
  const { eventType } = body;
  return {
    eventHash: EVENT_HASH,
    body,
    event: {
      version: 1,
      eventId: "event-1",
      eventType,
      objectKind: "container",
      objectId: rootState.containerId,
      organizationId: ORGANIZATION,
      previousManifestHash: ROOT.manifestHash,
      dependencyManifestHashes: [],
      bodyHash: hash("b0"),
      signerUserId: "alice",
      signerDeviceId: "device-1",
      signerKeyFingerprint: hash("f0"),
      signedAt: "2026-04-07T12:00:00.000Z",
      ...fields,
    },
  };
};

/** The hash of the manifest `state` derives. */
async function manifestHashOf(state: Scene): Promise<string> {
  return computeAccessManifestHash(await manifestOf(state));
}

export async function manifestOf(state: Scene): Promise<AccessManifest> {
  return deriveContainerAccessManifest(
    state as unknown as ContainerAccessManifestState,
  );
}

/** The create of a root that `alice` administers. */
export const rootBody = {
  eventType: "container.create",
  parentContainerId: null,
  parentManifestHash: null,
  metadataDocumentId: "document-new",
  systemSlot: null,
  ...key1,
  directGrants: [grant("user", "alice")],
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

/** The create of a container, by its event alone. */
export const created = (body: Scene, fields: Scene = {}): Scene => ({
  event: eventOf(body, {
    objectId: "container-new",
    previousManifestHash: null,
    ...fields,
  }),
  expectedManifestHash: hash("00"),
});

/** The state that create leaves. */
export const stateOf = (body: Scene): Scene => {
  const { eventType: _, ...fields } = body;
  return {
    version: 1,
    containerId: "container-new",
    organizationId: ORGANIZATION,
    epoch: 1,
    previousManifestHash: null,
    eventHash: EVENT_HASH,
    ...fields,
  };
};

/** A change to the root: its event, the root before it, and the root's path. */
export const onRoot = (body: Scene, fields: Scene = {}): Scene => ({
  event: eventOf(body, fields),
  previousManifest: ROOT,
  previousContainerPath: [ROOT],
  expectedManifestHash: hash("00"),
});

/** A change to the child, whose path is the root and the child. */
export const onChild = (body: Scene, fields: Scene = {}): Scene => ({
  event: eventOf(body, {
    objectId: childState.containerId,
    previousManifestHash: CHILD.manifestHash,
    ...fields,
  }),
  previousManifest: CHILD,
  previousContainerPath: [ROOT, CHILD],
  expectedManifestHash: hash("00"),
});

/** The root after an event: its state before, with `fields` in place. */
export const rootAfter = (fields: Scene): Scene => ({
  ...rootState,
  epoch: 2,
  previousManifestHash: ROOT.manifestHash,
  eventHash: EVENT_HASH,
  ...fields,
});

export const childAfter = (fields: Scene): Scene => ({
  ...childState,
  epoch: 3,
  previousManifestHash: CHILD.manifestHash,
  eventHash: EVENT_HASH,
  ...fields,
});

/** `scene` with the hash of the manifest it should derive: `state`'s. */
export async function expecting(scene: Scene, state: Scene): Promise<Scene> {
  return { ...scene, expectedManifestHash: await manifestHashOf(state) };
}
