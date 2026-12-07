import {
  create,
  reversed,
} from "./containerAccessBodyVectorShapes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  SLOT,
  userHead,
} from "./containerAccessVectors.testFixtures";

/** Bodies of `container.create`, sound and not. */
export const CREATE_BODIES: readonly (readonly [string, unknown])[] = [
  ["a create", create],
  ["a create with its keys in another order", reversed(create)],
  [
    "a create of a child",
    { ...create, parentContainerId: "p", parentManifestHash: hash("c1") },
  ],
  ["a create with a slot", { ...create, systemSlot: SLOT }],
  ["a create with a bad slot", { ...create, systemSlot: "sys_v1_short" }],
  ["a create with a parent id alone", { ...create, parentContainerId: "p" }],
  [
    "a create with a parent manifest alone",
    { ...create, parentManifestHash: hash("c1") },
  ],
  [
    "a create without grants",
    {
      ...create,
      directGrants: [],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
  ],
  [
    "a create with its lists out of order",
    {
      ...create,
      directGrants: [
        grant("user", "bob"),
        grant("user", "alice"),
        grant("group", "z"),
        grant("group", "a"),
      ],
      referencedPrincipalHeads: [groupHead("z"), groupHead("a")],
      referencedUserDeviceHeads: [userHead("bob"), userHead("alice")],
    },
  ],
  [
    "a create with a repeated grant",
    {
      ...create,
      directGrants: [grant("user", "alice"), grant("user", "alice", "read")],
    },
  ],
  [
    "a create with a repeated principal head",
    {
      ...create,
      referencedPrincipalHeads: [groupHead("group-1"), groupHead("group-1")],
    },
  ],
  [
    "a create with a repeated user head",
    {
      ...create,
      referencedUserDeviceHeads: [userHead("alice"), userHead("alice")],
    },
  ],
  [
    "a create that cites an organization",
    {
      ...create,
      referencedPrincipalHeads: [
        groupHead("group-1", { principalType: "organization" }),
      ],
    },
  ],
  [
    "a create with a group grant and no head",
    { ...create, referencedPrincipalHeads: [] },
  ],
  [
    "a create with a head and no group grant",
    { ...create, directGrants: [grant("user", "alice")] },
  ],
  [
    "a create with a user grant and no head",
    { ...create, referencedUserDeviceHeads: [] },
  ],
  [
    "a create with a user head and no grant",
    { ...create, directGrants: [grant("group", "group-1")] },
  ],
  [
    "a create missing both kinds of head",
    { ...create, referencedPrincipalHeads: [], referencedUserDeviceHeads: [] },
  ],
  ["a create with grants that are no array", { ...create, directGrants: {} }],
  [
    "a create with no arrays at all",
    {
      ...create,
      directGrants: 1,
      referencedPrincipalHeads: 1,
      referencedUserDeviceHeads: 1,
    },
  ],
  [
    "a create with user heads that are no array and a bad parent",
    {
      ...create,
      referencedUserDeviceHeads: null,
      parentContainerId: 1,
    },
  ],
  [
    "a create with a bad parent and a bad key",
    { ...create, parentManifestHash: "nope", containerKeyPublicKey: 1 },
  ],
  [
    "a create with a bad key and a bad slot",
    { ...create, containerKeyPublicKey: 1, systemSlot: "nope" },
  ],
  [
    "a create with a bad slot and no document",
    { ...create, systemSlot: 1, metadataDocumentId: "" },
  ],
  [
    "a create with no document and a bad grant",
    { ...create, metadataDocumentId: "", directGrants: [1] },
  ],
  [
    "a create with a bad grant and a bad head",
    {
      ...create,
      directGrants: [grant("user", "")],
      referencedPrincipalHeads: [1],
    },
  ],
  [
    "a create with a bad principal head and a bad user head",
    {
      ...create,
      referencedPrincipalHeads: [groupHead("")],
      referencedUserDeviceHeads: [1],
    },
  ],
  [
    "a create with a user head past the last key epoch",
    {
      ...create,
      referencedUserDeviceHeads: [userHead("alice", { userKeyEpoch: 4097 })],
    },
  ],
  [
    "a create with an id with a lone surrogate",
    { ...create, metadataDocumentId: "d\ud800" },
  ],
  [
    "a create with a grant to a lone surrogate",
    {
      ...create,
      directGrants: [grant("user", "\ud800")],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [userHead("\ud800")],
    },
  ],
  ["a create with an extra key", { ...create, extra: 1 }],
];
