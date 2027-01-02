import { test } from "bun:test";
import { hash } from "../containerAccess/containerAccessVectors.testFixtures";
import {
  fieldProbeCases,
  namedCases,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import type { DocumentLinkSetManifestState } from "./documentAccessTypes";
import { linkSetState } from "./documentAccessVectors.testFixtures";
import { deriveDocumentLinkSetManifest } from "./documentLinkSetManifest";

const DERIVE = "deriveDocumentLinkSetManifest";
const STRUCTURAL = "documentLinkSetStructuralHash";
const GRANT_ROOT = "documentLinkSetGrantRoot";
const KEY_TARGET = "documentLinkSetKeyTargetHash";
const SNAPSHOT = "verifyDocumentLinkSetSnapshot";

const STATE = linkSetState(["container-first", "container-second"], {
  epoch: 2,
  previousManifestHash: hash("d1"),
});

const LINKED: readonly (readonly [string, unknown])[] = [
  ["two containers", ["container-first", "container-second"]],
  ["two containers out of order", ["container-second", "container-first"]],
  ["one container", ["container-first"]],
  ["no containers", []],
  ["a repeated container", ["container-first", "container-first"]],
  ["containers ordered by code unit", ["\u{1f600}", "￿", "b", "B", "é"]],
  ["containers that differ by a lone surrogate", ["a\ud800", "a\udc00"]],
  ["a repeated container with a lone surrogate", ["a\ud800", "a\ud800"]],
  ["an empty container id", ["container-first", ""]],
  ["a container id that is no string", ["container-first", 1]],
  ["a container id that is undefined", [undefined]],
  ["a repeat after a container that is no string", ["a", "a", 1]],
  ["containers that are no array", { 0: "container-first" }],
  ["containers that are a string", "container-first"],
  ["no list of containers", undefined],
];

const STATES: readonly (readonly [string, unknown])[] = [
  ["a state", STATE],
  ["a first state", linkSetState(["container-first"])],
  [
    "a state with its keys in another order",
    Object.fromEntries(Object.entries(STATE).reverse()),
  ],
  ["a state with an extra key", { ...STATE, extra: 1 }],
  ["a state of another version", { ...STATE, version: 2 }],
  [
    "a state of another version without containers",
    { ...STATE, version: 2, linkedContainerIds: [] },
  ],
  [
    "a state without containers and with a bad epoch",
    { ...STATE, linkedContainerIds: [], epoch: 0 },
  ],
  [
    "a state with a repeated container and no document",
    { ...STATE, linkedContainerIds: ["a", "a"], documentId: 1 },
  ],
  [
    "a state with two ids with lone surrogates",
    { ...STATE, organizationId: "o\ud800", documentId: "d\udc00" },
  ],
  [
    "a state with a container with a lone surrogate",
    { ...STATE, linkedContainerIds: ["c\ud800"] },
  ],
  ["a state of a huge epoch", { ...STATE, epoch: Number.MAX_SAFE_INTEGER }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [STATE]],
  ...LINKED.map(
    ([name, linkedContainerIds]) =>
      [`a state of ${name}`, { ...STATE, linkedContainerIds }] as const,
  ),
];

const cases: KeyingVectorCase[] = [
  ...namedCases(DERIVE, STATES, (state) => ({ state })),
  ...fieldProbeCases(DERIVE, "state", STATE),
];

test("document link sets answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "document/document_link_set.jsonl",
    [
      "deriveDocumentLinkSetManifest, the three hashes it commits to, and",
      "verifyDocumentLinkSetSnapshot.",
      "Recorded from packages/crypto/src/keying/documentAccess and",
      "keying/access/accessManifestSnapshot.ts at c03bd462e, before the core",
      "replaced them, under Bun 1.4.3.",
    ],
    cases,
    {
      [DERIVE]: (args: { state: DocumentLinkSetManifestState }) =>
        deriveDocumentLinkSetManifest(args.state),
    },
    { coreOnly: [STRUCTURAL, GRANT_ROOT, KEY_TARGET, SNAPSHOT] },
  );
});
