import {
  GROUP,
  key1,
  key2,
  onChild,
  onRoot,
  ROOT,
  rotation,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  rootState,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

export const grantBob = {
  eventType: "container.grant",
  ...key1,
  grant: grant("user", "bob", "read"),
  referencedPrincipalHead: null,
  referencedUserDeviceHead: userHead("bob"),
};
export const grantGroup = {
  ...grantBob,
  grant: grant("group", "group-1", "write"),
  referencedPrincipalHead: GROUP,
  referencedUserDeviceHead: null,
};
export const recite = { eventType: "container.recite", ...key1 };

export const revokeBob = {
  eventType: "container.revoke",
  parentManifestHash: null,
  ...key2,
  ...rotation,
  referencedUserDeviceHeads: [userHead("alice")],
  subjectId: "bob",
  subjectType: "user",
};
export const rekey = {
  eventType: "container.rekey",
  parentManifestHash: null,
  ...key2,
  ...rotation,
  referencedPrincipalHeads: [],
  referencedUserDeviceHeads: [userHead("alice")],
};

export const OTHER = verified(
  { ...rootState, containerId: "container-other" },
  "a4",
);
export const move = {
  eventType: "container.move",
  parentContainerId: "container-other",
  parentManifestHash: OTHER.manifestHash,
  ...key2,
  ...rotation,
  referencedUserDeviceHeads: [userHead("alice"), userHead("bob")],
};

export const cited = { dependencyManifestHashes: [ROOT.manifestHash] };
export const underRoot = { parentManifestHash: ROOT.manifestHash };

/** The root before an event, with `fields` of its state replaced. */
export const rootWith = (fields: Scene) =>
  verified({ ...rootState, ...fields }, "a1");
export const after = (
  previous: Scene,
  body: Scene,
  fields: Scene = {},
): Scene => ({
  ...onRoot(body, fields),
  previousManifest: previous,
  previousContainerPath: [previous],
});
/** An event on the root after a state no verifier wrote; its path is sound. */
export const forged = (fields: Scene, body: Scene): Scene => ({
  ...onRoot(body),
  previousManifest: rootWith(fields),
});
export const moved = (
  body: Scene,
  destination: readonly unknown[] | undefined,
) => ({
  ...onChild(body),
  destinationParentContainerPath: destination,
});
