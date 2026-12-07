import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import type { PrincipalPolicySignedState } from "../principalPolicy/principalPolicyTypes";
import { principalHistoryIndexLeaf } from "./principalPolicyHistoryIndex";

const OP = "principalHistoryIndexLeaf";

/** The fields a leaf covers. A signed state has more, and none of them count. */
const leafFields = {
  principalType: "group",
  principalId: "group-1",
  version: 7,
  keyEpoch: 2,
  keyFingerprint: "ab".repeat(32),
  stateHash: "cd".repeat(32),
  signature: "c2lnbmF0dXJl",
};

const STATES: readonly (readonly [string, unknown])[] = [
  ["a group's state", leafFields],
  ["an organization's state", { ...leafFields, principalType: "organization" }],
  [
    "a state with its keys in another order",
    Object.fromEntries(Object.entries(leafFields).reverse()),
  ],
  [
    "a state with other fields",
    {
      ...leafFields,
      signedAt: "2026-04-07T12:00:00.000Z",
      membershipRoot: "ef".repeat(32),
      unsaid: undefined,
    },
  ],
  [
    "a state with an id of other scripts",
    { ...leafFields, principalId: "\u00e9\u{1f600}\ue000" },
  ],
  [
    "a state with two refused fields",
    { ...leafFields, signature: undefined, principalId: "p\ud800" },
  ],
  ["an empty state", {}],
];

const cases: KeyingVectorCase[] = [
  ...STATES.map(([name, value]) => ({
    name: `${OP} of ${name}`,
    op: OP,
    args: { state: value },
  })),
  ...fieldProbeCases(OP, "state", leafFields),
];

test("the history index leaf answers as its recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/history_index_leaf.jsonl",
    [
      "principalHistoryIndexLeaf.",
      "Recorded from packages/crypto/src/keying/principalPolicyHistory at",
      "384338cc1, before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [OP]: (args: { state: PrincipalPolicySignedState }) =>
        principalHistoryIndexLeaf(args.state),
    },
  );
});
