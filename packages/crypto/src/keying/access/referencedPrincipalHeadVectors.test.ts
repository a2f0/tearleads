import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  normalizeReferencedPrincipalHead,
  normalizeReferencedPrincipalHeads,
} from "./referencedPrincipalHead";

const ONE = "normalizeReferencedPrincipalHead";
const MANY = "normalizeReferencedPrincipalHeads";

const head = {
  principalType: "group",
  principalId: "group-1",
  version: 3,
  keyEpoch: 2,
  stateHash: "ab".repeat(32),
  keyFingerprint: "cd".repeat(32),
};

const named = (principalType: string, principalId: string) => ({
  ...head,
  principalType,
  principalId,
});

const HEADS: readonly (readonly [string, unknown])[] = [
  ["a group's head", head],
  ["an organization's head", { ...head, principalType: "organization" }],
  [
    "a head with its keys in another order",
    Object.fromEntries(Object.entries(head).reverse()),
  ],
  ["a user's head", { ...head, principalType: "user" }],
  [
    "counters at the largest safe integer",
    { ...head, version: Number.MAX_SAFE_INTEGER, keyEpoch: 1 },
  ],
  ["a version past the safe integers", { ...head, version: 2 ** 53 }],
  ["a key epoch past the safe integers", { ...head, keyEpoch: 2 ** 53 }],
  [
    "an unsafe version and an unknown type",
    { ...head, version: 2 ** 53, principalType: "user" },
  ],
  [
    "an unsafe version and a key epoch of zero",
    { ...head, version: 2 ** 53, keyEpoch: 0 },
  ],
  ["an id of other scripts", { ...head, principalId: "é\u{1f600}" }],
  ["an id with a lone surrogate", { ...head, principalId: "p\ud800" }],
  [
    "an id with a lone surrogate and a bad hash",
    { ...head, principalId: "p\ud800", stateHash: "nope" },
  ],
  ["a head with an extra key", { ...head, extra: 1 }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [head]],
];

const LISTS: readonly (readonly [string, readonly unknown[]])[] = [
  ["no heads", []],
  ["one head", [head]],
  [
    "heads out of order",
    [
      named("organization", "b"),
      named("group", "b"),
      named("organization", "a"),
      named("group", "a"),
    ],
  ],
  [
    "ids ordered by code unit",
    [
      named("group", "\u{1f600}"),
      named("group", "￿"),
      named("group", "b"),
      named("group", "B"),
      named("group", "é"),
      named("group", "a:b"),
      named("group", "a"),
    ],
  ],
  [
    "one id under both types",
    [named("organization", "x"), named("group", "x")],
  ],
  ["a repeated head", [head, named("group", "group-2"), head]],
  [
    "one principal at two versions",
    [head, { ...head, version: 4, stateHash: "ef".repeat(32) }],
  ],
  [
    "a type and id that read as another's",
    [named("group", "a:organization:b"), named("group", "a")],
  ],
  ["a bad head after a repeated one", [head, head, { ...head, version: 0 }]],
  [
    "two bad heads",
    [
      { ...head, keyEpoch: 0 },
      { ...head, version: 0 },
    ],
  ],
  ["a head that is no object", [head, "group:group-1"]],
  ["an undefined head", [head, undefined]],
  [
    "ids that differ by a lone surrogate",
    [named("group", "a\udc00"), named("group", "a\ud800")],
  ],
  [
    "a repeated id with a lone surrogate",
    [named("group", "a\ud800"), named("group", "a\ud800")],
  ],
  [
    "an id with a lone surrogate among others",
    [named("group", ""), named("group", "\ud800"), named("group", "a")],
  ],
];

const cases: KeyingVectorCase[] = [
  ...HEADS.map(([name, value]) => ({
    name: `${ONE} of ${name}`,
    op: ONE,
    args: { value },
  })),
  ...fieldProbeCases(ONE, "value", head),
  ...LISTS.map(([name, values]) => ({
    name: `${MANY} of ${name}`,
    op: MANY,
    args: { values },
  })),
];

test("referenced principal heads answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/referenced_principal_heads.jsonl",
    [
      "normalizeReferencedPrincipalHead and normalizeReferencedPrincipalHeads.",
      "Recorded from packages/crypto/src/keying/access at 30a318fc7,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [ONE]: (args: { value: unknown }) =>
        normalizeReferencedPrincipalHead(args.value),
      [MANY]: (args: { values: readonly unknown[] }) =>
        normalizeReferencedPrincipalHeads(args.values),
    },
  );
});
