import { test } from "bun:test";
import {
  hash,
  KEY_1,
} from "../containerAccess/containerAccessVectors.testFixtures";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import { computeContainerKeyEpochHash } from "./containerKek";
import {
  computeContainerKekPublicCommitment,
  isContainerKekMaterialId,
} from "./containerKekMaterial";
import type {
  ContainerKekRecipientTarget,
  ContainerKeyEpoch,
} from "./containerKekTypes";
import {
  ALICE_KEY,
  CHILD_KEY_EPOCH,
  GROUP,
  GROUP_EPOCH_ID,
  KEY_OUT_OF_RANGE,
  ROOT_EPOCH_1,
  ROOT_ID,
  ROOT_KEY_EPOCH,
} from "./containerKekVectors.testFixtures";
import {
  computeContainerKekRecipientTargetHash,
  derivePrincipalRecipientKeyEpochId,
} from "./recipientTargets";

const EPOCH = "computeContainerKeyEpochHash";
const TARGETS = "computeContainerKekRecipientTargetHash";
const COMMITMENT = "computeContainerKekPublicCommitment";
const MATERIAL_ID = "isContainerKekMaterialId";
const PRINCIPAL_EPOCH = "derivePrincipalRecipientKeyEpochId";

const named = (
  op: string,
  argument: string,
  values: readonly (readonly [string, unknown])[],
): KeyingVectorCase[] =>
  values.map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: { [argument]: value },
  }));

const userTarget = {
  recipientKind: "user",
  recipientId: "alice",
  recipientKeyEpochId: ALICE_KEY.recipientKeyEpochId,
  recipientKeyFingerprint: ALICE_KEY.recipientKeyFingerprint,
};
const groupTarget = {
  recipientKind: "group",
  recipientId: "group-1",
  recipientKeyEpochId: GROUP_EPOCH_ID,
  recipientKeyFingerprint: GROUP.keyFingerprint,
};
const containerTarget = {
  recipientKind: "container",
  recipientId: ROOT_ID,
  recipientKeyEpochId: ROOT_EPOCH_1,
  recipientKeyFingerprint: hash("f1"),
};

const TARGET_LISTS: readonly (readonly [string, unknown])[] = [
  ["no targets", []],
  ["one target", [userTarget]],
  ["targets in order", [containerTarget, groupTarget, userTarget]],
  ["targets out of order", [userTarget, groupTarget, containerTarget]],
  ["a target twice", [userTarget, userTarget]],
  [
    "two targets of one recipient and epoch",
    [userTarget, { ...userTarget, recipientKeyFingerprint: hash("c9") }],
  ],
  [
    "two targets whose keys join to one text",
    [
      { ...userTarget, recipientId: "a:b", recipientKeyEpochId: "c" },
      { ...userTarget, recipientId: "a", recipientKeyEpochId: "b:c" },
    ],
  ],
  ["a bad target after a target twice", [userTarget, userTarget, {}]],
  ["a target that is no object", ["alice"]],
  [
    "a target of a kind that is none",
    [{ ...userTarget, recipientKind: "organization" }],
  ],
  [
    "a target whose id is not well-formed",
    [{ ...userTarget, recipientId: "a\ud800" }],
  ],
];

const commitment = {
  containerId: ROOT_ID,
  keyEpoch: 1,
  containerKeyPublicKey: KEY_1,
};
const COMMITMENTS: readonly (readonly [string, unknown])[] = [
  ["a key", commitment],
  ["a key at its second epoch", { ...commitment, keyEpoch: 2 }],
  [
    "a key of another container",
    { ...commitment, containerId: "container-child" },
  ],
  [
    "a key at the largest safe epoch",
    { ...commitment, keyEpoch: Number.MAX_SAFE_INTEGER },
  ],
  ["a key without a container", { ...commitment, containerId: "" }],
  ["a key at epoch zero", { ...commitment, keyEpoch: 0 }],
  ["a key at a negative epoch", { ...commitment, keyEpoch: -1 }],
  ["a key at a fraction of an epoch", { ...commitment, keyEpoch: 1.5 }],
  [
    "a key at an epoch that is no safe integer",
    { ...commitment, keyEpoch: 2 ** 53 },
  ],
  [
    "a key at an epoch that is not a number",
    { ...commitment, keyEpoch: Number.NaN },
  ],
  ["a key at an epoch that is text", { ...commitment, keyEpoch: "1" }],
  ["no key", { ...commitment, containerKeyPublicKey: null }],
  ["a key that is no text", { ...commitment, containerKeyPublicKey: 7 }],
  [
    "a key that is undefined",
    { ...commitment, containerKeyPublicKey: undefined },
  ],
  [
    "a key that is no base64",
    { ...commitment, containerKeyPublicKey: "not base64!" },
  ],
  [
    "a key with a lone surrogate",
    { ...commitment, containerKeyPublicKey: "\ud800" },
  ],
  ["a key that is too short", { ...commitment, containerKeyPublicKey: "QUJD" }],
  [
    "a key that is not canonical base64",
    { ...commitment, containerKeyPublicKey: `${KEY_1}\n` },
  ],
  [
    "a key with a coefficient out of range",
    { ...commitment, containerKeyPublicKey: KEY_OUT_OF_RANGE },
  ],
  [
    "a key of a container whose id is not well-formed",
    { ...commitment, containerId: "a\ud800" },
  ],
];

const MATERIAL_IDS: readonly (readonly [string, unknown])[] = [
  ["a material id", ROOT_EPOCH_1],
  ["a material id in upper case", ROOT_EPOCH_1.toUpperCase()],
  [
    "a material id with an uppercase hash",
    `${ROOT_EPOCH_1.slice(0, -64)}${hash("AB")}`,
  ],
  ["a material id and a newline", `${ROOT_EPOCH_1}\n`],
  ["a material id with a short hash", ROOT_EPOCH_1.slice(0, -1)],
  ["a material id with a long hash", `${ROOT_EPOCH_1}a`],
  [
    "a material id of an earlier version",
    `tearleads.container-kek.v1.sha256:${hash("ab")}`,
  ],
  ["a hash alone", hash("ab")],
  ["a prefix alone", ROOT_EPOCH_1.slice(0, -64)],
  ["a legacy id", "key-epoch-1"],
  ["an empty text", ""],
  ["a material id with a lone surrogate", `${ROOT_EPOCH_1.slice(0, -1)}\ud800`],
];

const HEADS: readonly (readonly [string, unknown])[] = [
  ["a group", GROUP],
  [
    "an organization",
    { ...GROUP, principalType: "organization", principalId: "organization-1" },
  ],
  [
    "a group at the largest safe key epoch",
    { ...GROUP, keyEpoch: Number.MAX_SAFE_INTEGER },
  ],
  [
    "a group at a key epoch over the largest safe one",
    { ...GROUP, keyEpoch: 2 ** 53 },
  ],
  ["a group whose id holds a colon", { ...GROUP, principalId: "a:b" }],
  ["a group whose id is not well-formed", { ...GROUP, principalId: "a\ud800" }],
  ["a head that is no object", "group-1"],
];

test("container KEK parts answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_kek_parts.jsonl",
    [
      "The hashes and readers of a container KEK state's parts: a key epoch,",
      "a list of recipient targets, a public commitment, a material id, and a",
      "principal's recipient key epoch id.",
      "Recorded from packages/crypto/src/keying/containerKek at c03bd462e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [
      ...named(EPOCH, "keyEpoch", [
        ["a root's key epoch", ROOT_KEY_EPOCH],
        ["a child's key epoch", CHILD_KEY_EPOCH],
        [
          "a key epoch with its keys in another order",
          Object.fromEntries(Object.entries(CHILD_KEY_EPOCH).reverse()),
        ],
        ["a key epoch with a field too many", { ...ROOT_KEY_EPOCH, extra: 1 }],
        [
          "a key epoch whose id is not well-formed",
          { ...ROOT_KEY_EPOCH, id: "a\ud800" },
        ],
        [
          "a key epoch at a huge ordinal",
          { ...ROOT_KEY_EPOCH, keyEpoch: 1e300 },
        ],
      ]),
      ...PROBES.filter(
        ([, probe]) =>
          typeof probe !== "symbol" || probe.description === "value",
      ).map(
        ([name, probe]): KeyingVectorCase => ({
          name: `${EPOCH} of ${name} for a key epoch`,
          op: EPOCH,
          args: { keyEpoch: probe },
        }),
      ),
      ...fieldProbeCases(EPOCH, "keyEpoch", ROOT_KEY_EPOCH),
      ...named(TARGETS, "targets", TARGET_LISTS),
      ...fieldProbeCases(TARGETS, "target", userTarget).map(
        ({ name, op, args: { target } }): KeyingVectorCase => ({
          name,
          op,
          args: { targets: [groupTarget, target] },
        }),
      ),
      ...named(COMMITMENT, "input", COMMITMENTS),
      ...named(MATERIAL_ID, "value", MATERIAL_IDS),
      ...named(PRINCIPAL_EPOCH, "head", HEADS),
    ],
    {
      [EPOCH]: (args: { keyEpoch: ContainerKeyEpoch }) =>
        computeContainerKeyEpochHash(args.keyEpoch),
      [TARGETS]: (args: { targets: ContainerKekRecipientTarget[] }) =>
        computeContainerKekRecipientTargetHash(args.targets),
      [COMMITMENT]: (args: {
        input: Parameters<typeof computeContainerKekPublicCommitment>[0];
      }) => computeContainerKekPublicCommitment(args.input),
      [MATERIAL_ID]: (args: { value: string }) =>
        isContainerKekMaterialId(args.value),
      [PRINCIPAL_EPOCH]: (args: { head: ReferencedPrincipalHead }) =>
        derivePrincipalRecipientKeyEpochId(args.head),
    },
  );
});
