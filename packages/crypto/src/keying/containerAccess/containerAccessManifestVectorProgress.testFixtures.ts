import {
  after,
  rekey,
  rootWith,
} from "./containerAccessManifestVectorChangeBodies.testFixtures";
import {
  expecting,
  GROUP,
  GROUP_ROOT,
  key2,
  type NamedScene,
  rootAfter,
  type Scene,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  groupHead,
  hash,
  policyOf,
  userHead,
} from "./containerAccessVectors.testFixtures";

const groupRekey = (head: unknown) =>
  after(
    GROUP_ROOT,
    {
      ...rekey,
      referencedPrincipalHeads: [head],
      referencedUserDeviceHeads: [],
    },
    { previousManifestHash: GROUP_ROOT.manifestHash },
  );
const withPolicy = (scene: Scene): Scene => ({
  ...scene,
  principalPolicies: [policyOf(GROUP, ["alice"])],
});
const later = rootWith({
  referencedUserDeviceHeads: [userHead("alice", { userKeyEpoch: 2 })],
});
const userRekey = (head: unknown) =>
  after(later, { ...rekey, referencedUserDeviceHeads: [head] });
export const PROGRESS_SCENES: NamedScene[] = [
  [
    "a rekey that cites an older principal version",
    withPolicy(groupRekey(groupHead("group-1", { version: 2 }))),
  ],
  [
    "a rekey that cites an older principal key epoch",
    withPolicy(groupRekey(groupHead("group-1", { version: 4, keyEpoch: 1 }))),
  ],
  [
    "a rekey that cites another state at the same version",
    withPolicy(groupRekey(groupHead("group-1", { stateHash: hash("a0") }))),
  ],
  [
    "a rekey that cites another key at the same version",
    withPolicy(
      groupRekey(groupHead("group-1", { keyFingerprint: hash("a0") })),
    ),
  ],
  [
    "a rekey that cites another key epoch at the same version",
    withPolicy(groupRekey(groupHead("group-1", { keyEpoch: 3 }))),
  ],
  ["a rekey that cites an older user key epoch", userRekey(userHead("alice"))],
  [
    "a rekey that cites another user key at the same state",
    userRekey(
      userHead("alice", { userKeyEpoch: 2, keyFingerprint: hash("a0") }),
    ),
  ],
  [
    "a rekey that cites a later user key epoch at the same state",
    userRekey(userHead("alice", { userKeyEpoch: 3 })),
  ],
  [
    "a rekey that cites another user key at the same key epoch",
    userRekey(
      userHead("alice", {
        userKeyEpoch: 2,
        userDeviceStateHash: hash("a0"),
        keyFingerprint: hash("a0"),
      }),
    ),
  ],
];

const laterUser = rootWith({
  referencedUserDeviceHeads: [userHead("alice", { userKeyEpoch: 2 })],
});
export const PROGRESS_ACCEPTED: NamedScene[] = [
  [
    "a rekey that cites a later user state",
    await expecting(
      after(laterUser, {
        ...rekey,
        referencedUserDeviceHeads: [
          userHead("alice", {
            userKeyEpoch: 3,
            userDeviceStateHash: hash("a0"),
          }),
        ],
      }),
      rootAfter({
        ...key2,
        referencedUserDeviceHeads: [
          userHead("alice", {
            userKeyEpoch: 3,
            userDeviceStateHash: hash("a0"),
          }),
        ],
      }),
    ),
  ],
  [
    "a rekey that cites a later principal state",
    await expecting(
      {
        ...after(
          GROUP_ROOT,
          {
            ...rekey,
            referencedPrincipalHeads: [
              groupHead("group-1", { version: 4, stateHash: hash("a0") }),
            ],
            referencedUserDeviceHeads: [],
          },
          {
            previousManifestHash: GROUP_ROOT.manifestHash,
          },
        ),
        principalPolicies: [policyOf(GROUP, ["alice"])],
      },
      {
        ...rootAfter(key2),
        previousManifestHash: GROUP_ROOT.manifestHash,
        directGrants: GROUP_ROOT.state.directGrants,
        referencedPrincipalHeads: [
          groupHead("group-1", { version: 4, stateHash: hash("a0") }),
        ],
        referencedUserDeviceHeads: [],
      },
    ),
  ],
];
