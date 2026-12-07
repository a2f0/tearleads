import {
  create,
  groupGrant,
  move,
  noKey,
  recite,
  rekey,
  reversed,
  revoke,
  userGrant,
} from "./containerAccessBodyVectorShapes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  KEY_1,
  userHead,
} from "./containerAccessVectors.testFixtures";

/** Bodies of the events that follow a create, and values that are no body. */
export const CHANGE_BODIES: readonly (readonly [string, unknown])[] = [
  ["a grant to a user", userGrant],
  ["a grant to a group", groupGrant],
  ["a grant with its keys in another order", reversed(userGrant)],
  [
    "a user grant with a principal head",
    { ...userGrant, referencedPrincipalHead: groupHead("bob") },
  ],
  [
    "a group grant without its head",
    { ...groupGrant, referencedPrincipalHead: null },
  ],
  [
    "a group grant with another group's head",
    { ...groupGrant, referencedPrincipalHead: groupHead("group-2") },
  ],
  [
    "a group grant with a user head",
    { ...groupGrant, referencedUserDeviceHead: userHead("group-1") },
  ],
  [
    "a user grant without its head",
    { ...userGrant, referencedUserDeviceHead: null },
  ],
  [
    "a user grant with another user's head",
    { ...userGrant, referencedUserDeviceHead: userHead("carol") },
  ],
  [
    "a user grant with both heads",
    {
      ...userGrant,
      referencedPrincipalHead: groupHead("bob"),
      referencedUserDeviceHead: null,
    },
  ],
  [
    "a grant with an organization's head",
    {
      ...groupGrant,
      referencedPrincipalHead: groupHead("group-1", {
        principalType: "organization",
      }),
    },
  ],
  [
    "a grant of an unknown level",
    { ...userGrant, grant: grant("user", "bob", "owner") },
  ],
  [
    "a grant to an unknown kind",
    { ...userGrant, grant: grant("device", "bob") },
  ],
  [
    "a grant with a bad level and a bad kind",
    { ...userGrant, grant: grant(1, "", 1) },
  ],
  [
    "a grant that is null and bad heads",
    {
      ...userGrant,
      grant: null,
      referencedPrincipalHead: 1,
      referencedUserDeviceHead: 1,
    },
  ],
  [
    "a grant with a bad principal head and a bad user head",
    { ...userGrant, referencedPrincipalHead: 1, referencedUserDeviceHead: 1 },
  ],
  [
    "a grant with a missing head and a bad key",
    { ...userGrant, referencedUserDeviceHead: null, containerKeyPublicKey: 1 },
  ],
  [
    "a grant with undefined heads",
    {
      ...userGrant,
      referencedPrincipalHead: undefined,
      referencedUserDeviceHead: undefined,
    },
  ],
  ["a grant with an extra key", { ...userGrant, extra: 1 }],
  ["a revoke", revoke],
  [
    "a revoke of a group",
    { ...revoke, subjectType: "group", subjectId: "group-1" },
  ],
  ["a revoke under a parent", { ...revoke, parentManifestHash: hash("c1") }],
  [
    "a revoke with heads out of order",
    { ...revoke, referencedUserDeviceHeads: [userHead("b"), userHead("a")] },
  ],
  [
    "a revoke with heads that are no array and a bad parent",
    { ...revoke, referencedUserDeviceHeads: 1, parentManifestHash: 1 },
  ],
  [
    "a revoke with a bad parent and a bad key",
    { ...revoke, parentManifestHash: 1, containerKeyPublicKey: 1 },
  ],
  [
    "a revoke with a bad key and a bad keyring hash",
    { ...revoke, containerKeyPublicKey: 1, keyringHash: 1 },
  ],
  [
    "a revoke with bad hashes",
    { ...revoke, keyringHash: "nope", predecessorBridgeHash: "nope" },
  ],
  [
    "a revoke with a bad bridge hash and a bad head",
    { ...revoke, predecessorBridgeHash: 1, referencedUserDeviceHeads: [1] },
  ],
  [
    "a revoke with a repeated head and no subject",
    {
      ...revoke,
      referencedUserDeviceHeads: [userHead("a"), userHead("a")],
      subjectId: "",
    },
  ],
  [
    "a revoke with no subject and an unknown kind",
    { ...revoke, subjectId: 1, subjectType: "device" },
  ],
  ["a revoke with an extra key", { ...revoke, extra: 1 }],
  ["a rekey", rekey],
  ["a rekey of a root", { ...rekey, parentManifestHash: null }],
  ["a rekey with its keys in another order", reversed(rekey)],
  ["a rekey without a key", { ...rekey, containerKeyPublicKey: null }],
  [
    "a rekey without a key or an epoch",
    { ...rekey, containerKeyPublicKey: null, containerKeyEpochId: null },
  ],
  ["a rekey without an epoch", { ...rekey, containerKeyEpochId: null }],
  [
    "a rekey with principal heads that are no array and a bad key",
    {
      ...rekey,
      referencedPrincipalHeads: 1,
      containerKeyPublicKey: 1,
    },
  ],
  [
    "a rekey with no arrays",
    { ...rekey, referencedPrincipalHeads: 1, referencedUserDeviceHeads: 1 },
  ],
  [
    "a rekey with user heads that are no array and a bad key",
    {
      ...rekey,
      referencedUserDeviceHeads: 1,
      containerKeyPublicKey: 1,
    },
  ],
  [
    "a rekey with a bad key and a bad parent",
    { ...rekey, containerKeyPublicKey: 1, parentManifestHash: 1 },
  ],
  [
    "a rekey with a bad parent and a bad epoch",
    { ...rekey, parentManifestHash: 1, containerKeyEpochId: "" },
  ],
  [
    "a rekey with a bad epoch and bad hashes",
    {
      ...rekey,
      containerKeyEpochId: 1,
      keyringHash: 1,
      predecessorBridgeHash: 1,
    },
  ],
  [
    "a rekey with a bad bridge hash and a bad principal head",
    {
      ...rekey,
      predecessorBridgeHash: 1,
      referencedPrincipalHeads: [1],
    },
  ],
  [
    "a rekey that cites an organization and a bad user head",
    {
      ...rekey,
      referencedPrincipalHeads: [
        groupHead("o", { principalType: "organization" }),
      ],
      referencedUserDeviceHeads: [1],
    },
  ],
  ["a rekey with an extra key", { ...rekey, extra: 1 }],
  ["a recite", recite],
  [
    "a recite with a key",
    { ...recite, containerKeyEpochId: "e", containerKeyPublicKey: KEY_1 },
  ],
  [
    "a recite with a bad key and a bad epoch",
    { ...recite, containerKeyPublicKey: 1, containerKeyEpochId: 1 },
  ],
  ["a recite with an extra key", { ...recite, extra: 1 }],
  ["a move", move],
  [
    "a move to nowhere",
    { ...move, parentContainerId: null, parentManifestHash: null },
  ],
  ["a move with a parent id alone", { ...move, parentManifestHash: null }],
  [
    "a move with heads that are no array and a bad parent",
    { ...move, referencedUserDeviceHeads: 1, parentContainerId: 1 },
  ],
  [
    "a move with a bad parent and a bad key",
    { ...move, parentContainerId: "", containerKeyPublicKey: 1 },
  ],
  [
    "a move with a bad key and bad hashes",
    { ...move, containerKeyPublicKey: 1, keyringHash: 1 },
  ],
  [
    "a move with bad hashes and a bad head",
    { ...move, predecessorBridgeHash: 1, referencedUserDeviceHeads: [1] },
  ],
  ["a move with an extra key", { ...move, extra: 1 }],
  ["a body of an unknown type", { eventType: "container.destroy" }],
  ["a document event's body", { eventType: "document.link" }],
  ["a body without a type", { ...noKey }],
  ["a body whose type is a number", { eventType: 1 }],
  [
    "a body whose type has a lone surrogate",
    { eventType: "container.create\ud800" },
  ],
  ["an empty object", {}],
  ["nothing", undefined],
  ["null", null],
  ["a string", "container.create"],
  ["an array", [create]],
  ["a map", new Map()],
];
