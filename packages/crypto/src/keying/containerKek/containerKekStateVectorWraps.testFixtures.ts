import {
  grant,
  groupHead,
  hash,
  policyOf,
  userHead,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  ALICE,
  ALICE_KEY,
  BOB_KEY,
  BOB_WRAP,
  CHILD,
  CHILD_EPOCH_1,
  CHILD_WRAPS,
  childScene,
  epochOf,
  GROUP,
  GROUP_EPOCH_ID,
  GROUP_WRAP,
  grantedScene,
  grantedState,
  manifestOf,
  type NamedScene,
  PARENT_WRAP,
  ROOT,
  ROOT_EPOCH_1,
  ROOT_EPOCH_2,
  ROOT_WRAP,
  rootKeyed,
  rootScene,
  type Scene,
  userKeyOf,
  userWrap,
  wrapOf,
} from "./containerKekVectors.testFixtures";

/*
 * Container KEK states a verifier refuses for their wraps: one that is no
 * wrap, one no manifest justifies, one a recipient lacks, and one too many.
 */

const carol = userHead("carol", { userDeviceStateHash: hash("c0") });
const groupRoot = (fields: Scene = {}) => ({
  directGrants: [grant("group", "group-1")],
  referencedPrincipalHeads: [GROUP],
  referencedUserDeviceHeads: [],
  ...fields,
});

const wrapsWith = (fields: Scene): Scene => ({
  ...rootScene,
  wraps: [{ ...ROOT_WRAP, ...fields }],
});

/** The root after it dropped carol without a new key. */
const carolAtFirst = manifestOf(
  {
    ...rootKeyed,
    directGrants: [grant("user", "alice"), grant("user", "carol")],
    referencedUserDeviceHeads: [ALICE, carol],
  },
  "a1",
);
const CAROL_KEY = userKeyOf(carol);

/** A group whose key changed while its state hash and epoch did not. */
const groupBefore = groupHead("group-1", { keyFingerprint: hash("c8") });
const groupAtFirst = manifestOf(
  { ...rootKeyed, ...groupRoot({ referencedPrincipalHeads: [groupBefore] }) },
  "a1",
);
const groupAfter = manifestOf(
  { ...grantedState, ...groupRoot() },
  "a3",
  "container.grant",
);

export const WRAP_SCENES: NamedScene[] = [
  ["wraps that are no list of objects", { ...rootScene, wraps: ["wrap"] }],
  ["a wrap that is null", { ...rootScene, wraps: [null] }],
  ["the same wrap twice", { ...rootScene, wraps: [ROOT_WRAP, ROOT_WRAP] }],
  [
    "two wraps to one recipient",
    {
      ...rootScene,
      wraps: [ROOT_WRAP, { ...ROOT_WRAP, wrappedKey: "another" }],
    },
  ],
  [
    "two wraps whose keys join to one text",
    {
      ...rootScene,
      wraps: [
        { ...ROOT_WRAP, recipientId: "a:b", recipientKeyEpochId: "c" },
        { ...ROOT_WRAP, recipientId: "a", recipientKeyEpochId: "b:c" },
      ],
    },
  ],
  [
    "a bad wrap after two wraps to one recipient",
    { ...rootScene, wraps: [ROOT_WRAP, ROOT_WRAP, {}] },
  ],
  [
    "a wrap of another key epoch",
    wrapsWith({ containerKeyEpochId: ROOT_EPOCH_2 }),
  ],
  [
    "a wrap made at a manifest that is not in the history",
    wrapsWith({ wrapManifestHash: hash("a8") }),
  ],
  [
    "a wrap made at a manifest of another key epoch",
    {
      ...rootScene,
      containerManifestHistory: [
        manifestOf({ ...rootKeyed, containerKeyEpochId: ROOT_EPOCH_2 }, "a8"),
      ],
      wraps: [{ ...ROOT_WRAP, wrapManifestHash: hash("a8") }],
    },
  ],
  [
    "a wrap to a user its manifest does not grant",
    {
      ...grantedScene,
      wraps: [ROOT_WRAP, { ...BOB_WRAP, wrapManifestHash: ROOT.manifestHash }],
    },
  ],
  [
    "a wrap to another key epoch of its user",
    wrapsWith({ recipientKeyEpochId: "user:alice:2:other" }),
  ],
  ["a wrap to a group in a user's name", wrapsWith({ recipientKind: "group" })],
  [
    "a wrap with another fingerprint than its target",
    wrapsWith({ recipientKeyFingerprint: hash("c9") }),
  ],
  ["no wraps", { ...rootScene, wraps: [] }],
  ["a wrap missing for bob", { ...grantedScene, wraps: [ROOT_WRAP] }],
  [
    "a wrap to a user the container dropped",
    {
      ...rootScene,
      containerManifest: manifestOf(grantedState, "a3", "container.grant"),
      containerManifestHistory: [carolAtFirst],
      keyEpoch: epochOf(carolAtFirst),
      userRecipientKeys: [ALICE_KEY, BOB_KEY, CAROL_KEY],
      wraps: [
        ROOT_WRAP,
        BOB_WRAP,
        userWrap(ROOT_EPOCH_1, CAROL_KEY, carolAtFirst),
      ],
    },
  ],
  [
    "a wrap made at a manifest whose user has no key here",
    {
      ...rootScene,
      containerManifest: manifestOf(grantedState, "a3", "container.grant"),
      containerManifestHistory: [carolAtFirst],
      keyEpoch: epochOf(carolAtFirst),
      userRecipientKeys: [ALICE_KEY, BOB_KEY],
      wraps: [ROOT_WRAP, BOB_WRAP],
    },
  ],
  [
    "a wrap to a group whose key has changed since",
    {
      containerManifest: groupAfter,
      containerManifestHistory: [groupAtFirst],
      keyEpoch: epochOf(groupAtFirst),
      principalPolicies: [policyOf(GROUP, []), policyOf(groupBefore, [])],
      wraps: [
        wrapOf(
          ROOT_EPOCH_1,
          ["group", "group-1", GROUP_EPOCH_ID],
          groupBefore.keyFingerprint,
          groupAtFirst.manifestHash,
        ),
      ],
    },
  ],
  [
    "a child without the wrap to its parent",
    { ...childScene, wraps: CHILD_WRAPS.slice(0, 2) },
  ],
  [
    "a child whose wrap to its parent has another fingerprint",
    {
      ...childScene,
      wraps: [
        CHILD_WRAPS[0],
        GROUP_WRAP,
        { ...PARENT_WRAP, recipientKeyFingerprint: hash("c9") },
      ],
    },
  ],
  [
    "a child whose wrap to its parent names another epoch of it",
    {
      ...childScene,
      wraps: [
        CHILD_WRAPS[0],
        GROUP_WRAP,
        { ...PARENT_WRAP, recipientKeyEpochId: ROOT_EPOCH_2 },
      ],
    },
  ],
  [
    "a wrap whose ciphertext is not well-formed",
    wrapsWith({ kemCipherText: "kem-\ud800", wrappedKey: "\udc00" }),
  ],
  [
    "a child with the wrap of a user it does not grant",
    {
      ...childScene,
      userRecipientKeys: [ALICE_KEY, BOB_KEY],
      wraps: [...CHILD_WRAPS, userWrap(CHILD_EPOCH_1, BOB_KEY, CHILD)],
    },
  ],
];
