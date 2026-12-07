import {
  after,
  forged,
  grantBob,
  grantGroup,
  recite,
  rootWith,
} from "./containerAccessManifestVectorChangeBodies.testFixtures";
import {
  ALICE_POLICY,
  EVENT_HASH,
  expecting,
  GROUP,
  GROUP_ROOT,
  type NamedScene,
  noKey,
  onRoot,
  ROOT,
  rootAfter,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  hash,
  KEY_2,
  rootState,
  userHead,
  verified,
} from "./containerAccessVectors.testFixtures";

const reader = rootWith({ directGrants: [grant("user", "alice", "write")] });
export const GRANT_SCENES: NamedScene[] = [
  [
    "a grant without the manifest before it",
    { ...onRoot(grantBob), previousManifest: null },
  ],
  [
    "a grant after another manifest",
    onRoot(grantBob, { previousManifestHash: hash("b9") }),
  ],
  [
    "a grant whose event has no predecessor",
    onRoot(grantBob, { previousManifestHash: null }),
  ],
  [
    "a grant without its path",
    { ...onRoot(grantBob), previousContainerPath: undefined },
  ],
  [
    "a grant with an empty path",
    { ...onRoot(grantBob), previousContainerPath: [] },
  ],
  [
    "a grant whose path ends elsewhere",
    {
      ...onRoot(grantBob),
      previousContainerPath: [verified(rootState, "a9")],
    },
  ],
  ["a grant its signer may not make", after(reader, grantBob)],
  ["a grant by a stranger", onRoot(grantBob, { signerUserId: "mallory" })],
  [
    "a grant under another key epoch",
    onRoot({ ...grantBob, containerKeyEpochId: "key-epoch-2" }),
  ],
  [
    "a grant under another key",
    onRoot({ ...grantBob, containerKeyPublicKey: KEY_2 }),
  ],
  ["a grant that drops the key", onRoot({ ...grantBob, ...noKey })],
  [
    "a grant on another container",
    onRoot(grantBob, { objectId: "container-other" }),
  ],
  [
    "a grant to a user already cited at a later key epoch",
    after(
      rootWith({
        directGrants: [grant("user", "alice"), grant("user", "bob")],
        referencedUserDeviceHeads: [
          userHead("alice"),
          userHead("bob", { userKeyEpoch: 2 }),
        ],
      }),
      grantBob,
    ),
  ],
  [
    "a grant after a state with a bad grant",
    forged({ directGrants: [grant("user", "alice"), 1] }, grantBob),
  ],
  [
    "a grant after a state with a bad principal head",
    forged({ referencedPrincipalHeads: [1] }, grantBob),
  ],
  [
    "a grant after a state with a bad user head",
    forged({ referencedUserDeviceHeads: [userHead("alice"), 1] }, grantBob),
  ],
  [
    "a grant after a state with a bad parent",
    forged({ parentContainerId: "p" }, grantBob),
  ],
  [
    "a grant after a state without a document",
    forged({ metadataDocumentId: "" }, grantBob),
  ],
  [
    "a grant after a state without an organization",
    forged({ organizationId: "" }, grantBob),
  ],
  [
    "a grant after a state with an epoch that is no number",
    forged({ epoch: "1" }, grantBob),
  ],
  ["a recite at the last epoch", after(rootWith({ epoch: 512 }), recite)],
  [
    "a recite by a stranger at the last epoch",
    after(rootWith({ epoch: 513 }), recite, { signerUserId: "mallory" }),
  ],
  [
    "a recite under another key",
    onRoot({ ...recite, containerKeyPublicKey: KEY_2 }),
  ],
  ["a recite its signer may not make", after(reader, recite)],
  [
    "a recite after a state with grants that are no array",
    forged({ directGrants: 1 }, recite),
  ],
];

const grants = [grant("user", "alice"), grant("user", "bob", "read")];
const heads = [userHead("alice"), userHead("bob")];
const withBob = rootAfter({
  directGrants: grants,
  referencedUserDeviceHeads: heads,
});
const groupRootAfter = {
  ...GROUP_ROOT.state,
  epoch: 2,
  previousManifestHash: GROUP_ROOT.manifestHash,
  eventHash: EVENT_HASH,
};
const byGroup = {
  ...after(GROUP_ROOT, recite, {
    previousManifestHash: GROUP_ROOT.manifestHash,
  }),
};
export const GRANT_ACCEPTED: NamedScene[] = [
  ["a grant to a user", await expecting(onRoot(grantBob), withBob)],
  [
    "a grant to a user at the event's checkpoint",
    {
      ...(await expecting(onRoot(grantBob), withBob)),
      localCheckpoint: {
        objectKind: "container",
        objectId: rootState.containerId,
        organizationId: rootState.organizationId,
        epoch: 1,
        manifestHash: ROOT.manifestHash,
      },
    },
  ],
  [
    "a grant to a user behind its checkpoint",
    {
      ...(await expecting(onRoot(grantBob), withBob)),
      localCheckpoint: {
        objectKind: "container",
        objectId: rootState.containerId,
        organizationId: rootState.organizationId,
        epoch: 3,
        manifestHash: hash("00"),
      },
    },
  ],
  [
    "a grant to a group",
    await expecting(
      onRoot(grantGroup),
      rootAfter({
        directGrants: [
          grant("group", "group-1", "write"),
          grant("user", "alice"),
        ],
        referencedPrincipalHeads: [GROUP],
      }),
    ),
  ],
  [
    "a grant that changes a level",
    await expecting(
      onRoot({
        ...grantBob,
        grant: grant("user", "alice", "read"),
        referencedUserDeviceHead: userHead("alice"),
      }),
      rootAfter({ directGrants: [grant("user", "alice", "read")] }),
    ),
  ],
  ["a recite", await expecting(onRoot(recite), rootAfter({}))],
  [
    "a recite by a member of a group",
    await expecting(
      { ...byGroup, principalPolicies: [ALICE_POLICY] },
      groupRootAfter,
    ),
  ],
  ["a recite by a member of a group without its policy", byGroup],
  [
    "a recite on a container its event does not name",
    await expecting(
      onRoot(recite, { objectId: "container-other" }),
      rootAfter({}),
    ),
  ],
  [
    "a recite in an organization its event does not name",
    await expecting(
      onRoot(recite, { organizationId: "organization-2" }),
      rootAfter({}),
    ),
  ],
];
