import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { computeContainerAccessStructuralHash } from "./containerAccessState";
import type {
  ContainerAccessMetadata,
  ContainerAccessStructural,
} from "./containerAccessTypes";

const OP = "containerAccessStructuralHash";

const SLOT = `sys_v1_${"A-_z0".repeat(8)}abc`;

const child = {
  parentContainerId: "container-parent",
  parentManifestHash: "ab".repeat(32),
  systemSlot: SLOT,
  metadataDocumentId: "document-metadata",
};

const STATES: readonly (readonly [string, unknown])[] = [
  ["a child with a slot", child],
  ["a child without a slot", { ...child, systemSlot: null }],
  ["a root", { ...child, parentContainerId: null, parentManifestHash: null }],
  [
    "a state with its keys in another order",
    Object.fromEntries(Object.entries(child).reverse()),
  ],
  ["a parent id without its manifest", { ...child, parentManifestHash: null }],
  ["a parent manifest without its id", { ...child, parentContainerId: null }],
  ["a slot one character short", { ...child, systemSlot: SLOT.slice(0, -1) }],
  ["a slot one character long", { ...child, systemSlot: `${SLOT}a` }],
  [
    "a slot of another version",
    { ...child, systemSlot: SLOT.replace("v1", "v2") },
  ],
  ["a slot with a plus sign", { ...child, systemSlot: SLOT.replace("-", "+") }],
  ["a slot and a newline", { ...child, systemSlot: `${SLOT}\n` }],
  [
    "a slot with a lone surrogate",
    { ...child, systemSlot: `${SLOT.slice(0, -1)}\ud800` },
  ],
  [
    "ids of other scripts",
    {
      ...child,
      parentContainerId: "\u00e9\u{1f600}",
      metadataDocumentId: "\ue000",
    },
  ],
  [
    "two ids with lone surrogates",
    { ...child, parentContainerId: "p\ud800", metadataDocumentId: "m\udc00" },
  ],
  ["a state with an extra key", { ...child, extra: 1 }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [child]],
];

const cases: KeyingVectorCase[] = [
  ...STATES.map(([name, value]) => ({
    name: `${OP} of ${name}`,
    op: OP,
    args: { structural: value },
  })),
  ...fieldProbeCases(OP, "structural", child),
];

test("the structural hash answers as its recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/access_structural.jsonl",
    [
      "computeContainerAccessStructuralHash.",
      "Recorded from packages/crypto/src/keying/containerAccess at 384338cc1,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [OP]: (args: {
        structural: ContainerAccessStructural & ContainerAccessMetadata;
      }) => computeContainerAccessStructuralHash(args.structural),
    },
  );
});
