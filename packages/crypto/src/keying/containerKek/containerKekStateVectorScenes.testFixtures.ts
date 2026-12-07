import {
  grant,
  groupHead,
  hash,
  KEY_2,
  policyOf,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  ALICE_KEY,
  BOB_KEY,
  BOB_WRAP,
  childScene,
  epochOf,
  GRANTED,
  GROUP,
  GROUP_EPOCH_ID,
  grantedScene,
  KEY_OUT_OF_RANGE,
  manifestOf,
  type NamedScene,
  ROOT,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  ROOT_KEY_EPOCH,
  ROOT_WRAP,
  rootKeyed,
  rootScene,
  type Scene,
  userKeyOf,
  userWrap,
  wrapOf,
} from "./containerKekVectors.testFixtures";

/*
 * Container KEK states a verifier accepts, and ones it refuses for their key
 * epoch, their recipients, or their wraps. The ones it refuses for where the
 * container sits are in `containerKekStateVectorParents.testFixtures.ts`.
 */

const rootWith = (state: Scene, scene: Scene = {}): Scene => {
  const manifest = manifestOf({ ...rootKeyed, ...state }, "a1");
  return {
    ...rootScene,
    containerManifest: manifest,
    keyEpoch: epochOf(manifest),
    ...scene,
  };
};

const epochWith = (fields: Scene): Scene => ({
  ...rootScene,
  keyEpoch: { ...ROOT_KEY_EPOCH, ...fields },
});

const SURROGATE_ID = "container-\ud800";

export const ACCEPTED: NamedScene[] = [
  ["a root", rootScene],
  ["a child a user, a group, and its parent hold", childScene],
  ["a root that granted bob after its epoch began", grantedScene],
  [
    "a root whose wraps are served in another order",
    { ...grantedScene, wraps: [BOB_WRAP, ROOT_WRAP] },
  ],
  [
    "a root whose key epoch has its keys in another order",
    {
      ...rootScene,
      keyEpoch: Object.fromEntries(Object.entries(ROOT_KEY_EPOCH).reverse()),
    },
  ],
  [
    "a root nobody holds",
    rootWith(
      { directGrants: [], referencedUserDeviceHeads: [] },
      { userRecipientKeys: [], wraps: [] },
    ),
  ],
  [
    "a root nobody holds, handed no keys",
    rootWith(
      { directGrants: [], referencedUserDeviceHeads: [] },
      { userRecipientKeys: undefined, wraps: [] },
    ),
  ],
  [
    "a root handed a user key it has no grant for",
    { ...rootScene, userRecipientKeys: [ALICE_KEY, BOB_KEY] },
  ],
  [
    "a root whose history is given as none",
    { ...rootScene, containerManifestHistory: [] },
  ],
];

export const EPOCH_SCENES: NamedScene[] = [
  [
    "a manifest without a key epoch",
    rootWith({ containerKeyEpochId: null }, { keyEpoch: ROOT_KEY_EPOCH }),
  ],
  [
    "a manifest whose key epoch commits to nothing",
    rootWith({ containerKeyEpochId: "key-epoch-1" }),
  ],
  [
    "a manifest whose key epoch has an uppercase commitment",
    rootWith({ containerKeyEpochId: ROOT_EPOCH_1.toUpperCase() }),
  ],
  ["a key epoch of another id", epochWith({ id: ROOT_EPOCH_2 })],
  [
    "a key epoch of another container",
    epochWith({ containerId: "container-other" }),
  ],
  [
    "a manifest without a public key",
    rootWith({ containerKeyPublicKey: null }),
  ],
  [
    "a manifest with another public key",
    rootWith({ containerKeyPublicKey: KEY_2 }),
  ],
  ["a key epoch of another ordinal", epochWith({ keyEpoch: 2 })],
  [
    "a key epoch whose ordinal is no safe integer",
    epochWith({ keyEpoch: 2 ** 53 }),
  ],
  [
    "a manifest whose public key is no base64",
    rootWith({ containerKeyPublicKey: "not base64!" }),
  ],
  [
    "a manifest whose public key is too short",
    rootWith({ containerKeyPublicKey: "QUJD" }),
  ],
  [
    "a manifest whose public key has a coefficient out of range",
    rootWith({ containerKeyPublicKey: KEY_OUT_OF_RANGE }),
  ],
  [
    "a container whose id is not well-formed",
    rootWith(
      { containerId: SURROGATE_ID },
      { keyEpoch: { ...ROOT_KEY_EPOCH, containerId: SURROGATE_ID } },
    ),
  ],
  [
    "a key epoch made by another event",
    epochWith({ createdByEventHash: hash("e8") }),
  ],
  [
    "a key epoch of a manifest that is not in the history",
    epochWith({ accessManifestHash: hash("a8") }),
  ],
  [
    "a key epoch made by a manifest that is not in the history",
    epochWith({ createdByManifestHash: hash("a8") }),
  ],
  [
    "a key epoch made by a manifest of another epoch",
    {
      ...rootScene,
      containerManifestHistory: [
        manifestOf({ ...rootKeyed, containerKeyEpochId: ROOT_EPOCH_2 }, "a8"),
      ],
      keyEpoch: { ...ROOT_KEY_EPOCH, createdByManifestHash: hash("a8") },
    },
  ],
  [
    "a key epoch made by a grant",
    {
      ...grantedScene,
      containerManifestHistory: [],
      keyEpoch: epochOf(GRANTED),
      wraps: [userWrap(ROOT_EPOCH_1, ALICE_KEY, GRANTED), BOB_WRAP],
    },
  ],
  [
    "a key epoch made by a recitation",
    {
      ...rootScene,
      containerManifest: manifestOf(rootKeyed, "a1", "container.recite"),
    },
  ],
  [
    "a key epoch made after its first manifest",
    { ...grantedScene, keyEpoch: epochOf(GRANTED) },
  ],
  [
    "a root whose key epoch names a parent epoch",
    epochWith({ parentContainerKeyEpochId: ROOT_EPOCH_2 }),
  ],
];

const groupRoot = (fields: Scene = {}) => ({
  directGrants: [grant("group", "group-1")],
  referencedPrincipalHeads: [GROUP],
  referencedUserDeviceHeads: [],
  ...fields,
});
const groupWrap = wrapOf(
  ROOT_EPOCH_1,
  ["group", "group-1", GROUP_EPOCH_ID],
  GROUP.keyFingerprint,
  ROOT.manifestHash,
);
const groupScene = (state: Scene = {}, scene: Scene = {}) =>
  rootWith(groupRoot(state), {
    principalPolicies: [policyOf(GROUP, [])],
    userRecipientKeys: [],
    wraps: [groupWrap],
    ...scene,
  });

export const RECIPIENT_SCENES: NamedScene[] = [
  ["a root a group holds", groupScene()],
  [
    "a user key over the last key epoch",
    {
      ...rootScene,
      userRecipientKeys: [userKeyOf(userHead("alice", { userKeyEpoch: 4097 }))],
    },
  ],
  [
    "a user key whose epoch id names another state",
    {
      ...rootScene,
      userRecipientKeys: [{ ...ALICE_KEY, userDeviceStateHash: hash("c9") }],
    },
  ],
  [
    "a user key that is no object",
    { ...rootScene, userRecipientKeys: ["alice"] },
  ],
  [
    "two keys of one user",
    { ...rootScene, userRecipientKeys: [ALICE_KEY, ALICE_KEY] },
  ],
  [
    "a bad user key after two keys of one user",
    { ...rootScene, userRecipientKeys: [ALICE_KEY, ALICE_KEY, {}] },
  ],
  [
    "a user grant without the user's head",
    rootWith({ referencedUserDeviceHeads: [] }),
  ],
  [
    "a user grant without the user's key",
    { ...rootScene, userRecipientKeys: [] },
  ],
  [
    "a user key of another state than the head",
    rootWith({
      referencedUserDeviceHeads: [
        userHead("alice", { userDeviceStateHash: hash("c9") }),
      ],
    }),
  ],
  [
    "a user key of another epoch than the head",
    rootWith({
      referencedUserDeviceHeads: [userHead("alice", { userKeyEpoch: 2 })],
    }),
  ],
  [
    "a user key of another fingerprint than the head",
    rootWith({
      referencedUserDeviceHeads: [
        userHead("alice", { keyFingerprint: hash("c9") }),
      ],
    }),
  ],
  [
    "a group grant without the group's head",
    groupScene({ referencedPrincipalHeads: [] }),
  ],
  [
    "a group grant with the head of another group",
    groupScene({ referencedPrincipalHeads: [groupHead("group-2")] }),
  ],
  [
    "a group grant with an organization's head",
    groupScene({
      referencedPrincipalHeads: [
        groupHead("group-1", { principalType: "organization" }),
      ],
    }),
  ],
  [
    "a group grant without the group's policy",
    groupScene({}, { principalPolicies: [] }),
  ],
  [
    "a group grant with a policy of another state",
    groupScene(
      {},
      {
        principalPolicies: [
          policyOf(groupHead("group-1", { stateHash: hash("c9") }), []),
        ],
      },
    ),
  ],
  [
    "a group grant whose policy holds the state in its history",
    groupScene(
      {},
      {
        principalPolicies: [
          policyOf(
            groupHead("group-1", { version: 4, keyEpoch: 3 }),
            [],
            [{ state: { ...GROUP }, projection: [], grants: [] }],
          ),
        ],
      },
    ),
  ],
  [
    "a group whose key epoch is the largest safe integer",
    (() => {
      const head = groupHead("group-1", {
        keyEpoch: Number.MAX_SAFE_INTEGER,
      });
      return groupScene(
        { referencedPrincipalHeads: [head] },
        {
          principalPolicies: [policyOf(head, [])],
          wraps: [
            wrapOf(
              ROOT_EPOCH_1,
              [
                "group",
                "group-1",
                `group:group-1:${head.keyEpoch}:${head.stateHash}`,
              ],
              head.keyFingerprint,
              ROOT.manifestHash,
            ),
          ],
        },
      );
    })(),
  ],
  [
    "a group head with a field too many",
    (() => {
      const head = { ...GROUP, extra: 1 };
      return groupScene(
        { referencedPrincipalHeads: [head] },
        { principalPolicies: [policyOf(head, [])] },
      );
    })(),
  ],
  [
    "a group head whose fingerprint is no hash",
    (() => {
      const head = groupHead("group-1", { keyFingerprint: "nope" });
      return groupScene(
        { referencedPrincipalHeads: [head] },
        { principalPolicies: [policyOf(head, [])] },
      );
    })(),
  ],
  [
    "two grants to one user",
    rootWith({
      directGrants: [grant("user", "alice"), grant("user", "alice", "read")],
    }),
  ],
  [
    "a grant to a subject of no type",
    rootWith({ directGrants: [{ subjectId: "alice", accessLevel: "admin" }] }),
  ],
];
