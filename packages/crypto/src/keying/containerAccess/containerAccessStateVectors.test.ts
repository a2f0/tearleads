import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  computeContainerAccessKeyTargetHash,
  computeContainerDirectGrantRoot,
  deriveContainerAccessManifest,
} from "./containerAccess";
import type {
  ContainerAccessKeyState,
  ContainerAccessManifestState,
  ContainerDirectGrant,
} from "./containerAccessTypes";
import {
  grant,
  groupHead,
  hash,
  KEY_1,
  rootState,
  SLOT,
  userHead,
} from "./containerAccessVectors.testFixtures";

const DERIVE = "deriveContainerAccessManifest";
const GRANTS = "containerDirectGrantRoot";
const KEY = "containerAccessKeyTargetHash";

const state = {
  ...rootState,
  containerKeyEpochId: null,
  containerKeyPublicKey: null,
  directGrants: [grant("user", "alice"), grant("group", "group-1", "write")],
  referencedPrincipalHeads: [groupHead("group-1")],
};

const child = {
  ...state,
  containerId: "container-child",
  epoch: 4,
  previousManifestHash: hash("b1"),
  parentContainerId: "container-root",
  parentManifestHash: hash("c1"),
  systemSlot: SLOT,
  containerKeyEpochId: "key-epoch-1",
  containerKeyPublicKey: KEY_1,
};

const STATES: readonly (readonly [string, unknown])[] = [
  ["a root", state],
  ["a child with a key and a slot", child],
  [
    "a state with its keys in another order",
    Object.fromEntries(Object.entries(state).reverse()),
  ],
  [
    "a state without grants",
    {
      ...state,
      directGrants: [],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
  ],
  [
    "a state with its lists out of order",
    {
      ...state,
      directGrants: [
        grant("user", "bob", "read"),
        grant("user", "alice"),
        grant("group", "z"),
        grant("group", "a"),
      ],
      referencedPrincipalHeads: [groupHead("z"), groupHead("a")],
      referencedUserDeviceHeads: [userHead("bob"), userHead("alice")],
    },
  ],
  ["an epoch past the safe integers", { ...state, epoch: 2 ** 53 }],
  [
    "a parent id alone and a bad key",
    { ...state, parentContainerId: "p", containerKeyPublicKey: 1 },
  ],
  [
    "a bad parent hash and a bad epoch id",
    { ...state, parentManifestHash: "nope", containerKeyEpochId: 1 },
  ],
  [
    "a bad epoch id and a bad key",
    { ...state, containerKeyEpochId: 1, containerKeyPublicKey: 1 },
  ],
  [
    "a key alone and a bad slot",
    { ...state, containerKeyPublicKey: KEY_1, systemSlot: "nope" },
  ],
  [
    "a bad slot and no document",
    { ...state, systemSlot: "nope", metadataDocumentId: "" },
  ],
  [
    "no document and grants that are no array",
    { ...state, metadataDocumentId: 1, directGrants: 1 },
  ],
  [
    "no arrays at all",
    {
      ...state,
      directGrants: 1,
      referencedPrincipalHeads: 1,
      referencedUserDeviceHeads: 1,
    },
  ],
  [
    "user heads that are no array and a bad grant",
    { ...state, referencedUserDeviceHeads: 1, directGrants: [1] },
  ],
  [
    "a bad grant and a bad principal head",
    {
      ...state,
      directGrants: [grant("user", "")],
      referencedPrincipalHeads: [1],
    },
  ],
  [
    "a repeated grant and a bad principal head",
    {
      ...state,
      directGrants: [grant("user", "alice"), grant("user", "alice")],
      referencedPrincipalHeads: [1],
    },
  ],
  [
    "an organization's head and a bad user head",
    {
      ...state,
      referencedPrincipalHeads: [
        groupHead("group-1", { principalType: "organization" }),
      ],
      referencedUserDeviceHeads: [1],
    },
  ],
  [
    "a repeated user head and a missing principal head",
    {
      ...state,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [userHead("alice"), userHead("alice")],
    },
  ],
  [
    "a missing principal head and a wrong version",
    { ...state, referencedPrincipalHeads: [], version: 2 },
  ],
  [
    "a principal head without a grant",
    {
      ...state,
      referencedPrincipalHeads: [groupHead("group-1"), groupHead("group-2")],
    },
  ],
  [
    "a missing and a spare principal head",
    { ...state, referencedPrincipalHeads: [groupHead("group-2")] },
  ],
  [
    "a spare principal head and a missing user head",
    {
      ...state,
      referencedPrincipalHeads: [groupHead("group-1"), groupHead("group-2")],
      referencedUserDeviceHeads: [],
    },
  ],
  ["a missing user head", { ...state, referencedUserDeviceHeads: [] }],
  [
    "a user head without a grant",
    {
      ...state,
      referencedUserDeviceHeads: [userHead("alice"), userHead("bob")],
    },
  ],
  [
    "a missing and a spare user head",
    { ...state, referencedUserDeviceHeads: [userHead("bob")] },
  ],
  [
    "a spare user head and a wrong version",
    {
      ...state,
      referencedUserDeviceHeads: [userHead("alice"), userHead("bob")],
      version: 2,
    },
  ],
  [
    "a group and a user of one id",
    {
      ...state,
      directGrants: [grant("user", "same"), grant("group", "same")],
      referencedPrincipalHeads: [groupHead("same")],
      referencedUserDeviceHeads: [userHead("same")],
    },
  ],
  [
    "a wrong version and no container",
    { ...state, version: 2, containerId: "" },
  ],
  [
    "no container and no organization",
    { ...state, containerId: 1, organizationId: 1 },
  ],
  [
    "no organization and a bad epoch",
    { ...state, organizationId: "", epoch: 0 },
  ],
  [
    "a bad epoch and a bad predecessor",
    { ...state, epoch: 1.5, previousManifestHash: "nope" },
  ],
  [
    "a bad predecessor and a bad event hash",
    { ...state, previousManifestHash: 1, eventHash: 1 },
  ],
  [
    "ids with lone surrogates",
    {
      ...child,
      containerId: "c\ud800",
      organizationId: "o\ud800",
      parentContainerId: "p\ud800",
      metadataDocumentId: "m\ud800",
      containerKeyEpochId: "k\ud800",
    },
  ],
  [
    "a document id with a lone surrogate",
    { ...child, metadataDocumentId: "m\ud800", containerKeyEpochId: "k\ud800" },
  ],
  [
    "a grant to a lone surrogate",
    {
      ...child,
      directGrants: [grant("user", "\ud800")],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [userHead("\ud800")],
      containerKeyEpochId: "k\ud800",
    },
  ],
  [
    "a key epoch with a lone surrogate",
    { ...child, containerKeyEpochId: "k\ud800", containerId: "c\ud800" },
  ],
  [
    "a container id with a lone surrogate",
    { ...child, containerId: "c\ud800" },
  ],
  ["a negative zero epoch", { ...state, epoch: -0 }],
  [
    "ids of other scripts",
    {
      ...state,
      containerId: "é\u{1f600}",
      directGrants: [grant("user", "\u{1f600}"), grant("user", "￿")],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [userHead("\u{1f600}"), userHead("￿")],
    },
  ],
  ["a state with an extra key", { ...state, extra: 1 }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [state]],
];

const GRANT_LISTS: readonly (readonly [string, unknown])[] = [
  ["no grants", []],
  [
    "grants out of order",
    [
      grant("user", "b", "read"),
      grant("user", "a"),
      grant("group", "g", "write"),
    ],
  ],
  ["a repeated grant", [grant("user", "a"), grant("user", "a", "read")]],
  ["a group and a user of one id", [grant("user", "a"), grant("group", "a")]],
  [
    "a bad grant after a repeated one",
    [grant("user", "a"), grant("user", "a"), 1],
  ],
  ["a grant to a lone surrogate", [grant("user", "\ud800")]],
  ["a grant with an extra key", [{ ...grant("user", "a"), extra: 1 }]],
];

const KEY_STATES: readonly (readonly [string, unknown])[] = [
  ["no key", { containerKeyEpochId: null, containerKeyPublicKey: null }],
  [
    "a key and its epoch",
    { containerKeyEpochId: "key-epoch-1", containerKeyPublicKey: KEY_1 },
  ],
  ["a key alone", { containerKeyEpochId: null, containerKeyPublicKey: KEY_1 }],
  [
    "an epoch alone",
    { containerKeyEpochId: "key-epoch-1", containerKeyPublicKey: null },
  ],
  [
    "an epoch with a lone surrogate",
    { containerKeyEpochId: "k\ud800", containerKeyPublicKey: KEY_1 },
  ],
  [
    "a key state with an extra key",
    { containerKeyEpochId: null, containerKeyPublicKey: null, extra: 1 },
  ],
  ["nothing", undefined],
];

const cases: KeyingVectorCase[] = [
  ...STATES.map(([name, value]) => ({
    name: `${DERIVE} of ${name}`,
    op: DERIVE,
    args: { state: value },
  })),
  ...fieldProbeCases(DERIVE, "state", state),
  ...GRANT_LISTS.map(([name, grants]) => ({
    name: `${GRANTS} of ${name}`,
    op: GRANTS,
    args: { grants },
  })),
  ...fieldProbeCases(GRANTS, "grant", grant("user", "alice")).map((probe) => ({
    ...probe,
    args: { grants: Object.values(probe.args) },
  })),
  ...KEY_STATES.map(([name, keyState]) => ({
    name: `${KEY} of ${name}`,
    op: KEY,
    args: { keyState },
  })),
  ...fieldProbeCases(KEY, "keyState", {
    containerKeyEpochId: "key-epoch-1",
    containerKeyPublicKey: KEY_1,
  }),
];

test("container access states answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_access_state.jsonl",
    [
      "deriveContainerAccessManifest, computeContainerDirectGrantRoot, and",
      "computeContainerAccessKeyTargetHash.",
      "Recorded from packages/crypto/src/keying/containerAccess at f048d88be,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [DERIVE]: (args: { state: ContainerAccessManifestState }) =>
        deriveContainerAccessManifest(args.state),
      [GRANTS]: (args: { grants: readonly ContainerDirectGrant[] }) =>
        computeContainerDirectGrantRoot(args.grants),
      [KEY]: (args: { keyState: ContainerAccessKeyState }) =>
        computeContainerAccessKeyTargetHash(args.keyState),
    },
  );
});
