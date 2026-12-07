import { test } from "bun:test";
import { verifyDocumentLinkSetSnapshot } from "../access/accessManifestSnapshot";
import {
  hash,
  ORGANIZATION,
} from "../containerAccess/containerAccessVectors.testFixtures";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import type {
  DocumentLinkSetManifestState,
  DocumentLinkSetStructural,
} from "./documentAccessTypes";
import {
  DOCUMENT,
  linkSetState,
  manifestHashOf,
  manifestOf,
  type Scene,
} from "./documentAccessVectors.testFixtures";
import {
  computeDocumentLinkSetGrantRoot,
  computeDocumentLinkSetKeyTargetHash,
  computeDocumentLinkSetStructuralHash,
  deriveDocumentLinkSetManifest,
} from "./documentLinkSetManifest";

const DERIVE = "deriveDocumentLinkSetManifest";
const STRUCTURAL = "documentLinkSetStructuralHash";
const GRANT_ROOT = "documentLinkSetGrantRoot";
const KEY_TARGET = "documentLinkSetKeyTargetHash";
const SNAPSHOT = "verifyDocumentLinkSetSnapshot";

type SnapshotInput = Parameters<typeof verifyDocumentLinkSetSnapshot>[0];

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

const structuralCases: KeyingVectorCase[] = [
  ...STATES.map(([name, state]) => ({
    name: `${DERIVE} of ${name}`,
    op: DERIVE,
    args: { state },
  })),
  ...fieldProbeCases(DERIVE, "state", STATE),
  ...LINKED.map(([name, linkedContainerIds]) => ({
    name: `${STRUCTURAL} of ${name}`,
    op: STRUCTURAL,
    args: { structural: { linkedContainerIds } },
  })),
  ...[
    ["nothing", undefined],
    ["null", null],
    ["an empty object", {}],
    ["a whole state", STATE],
    ["an extra key", { linkedContainerIds: ["a"], extra: 1 }],
  ].map(([name, structural]) => ({
    name: `${STRUCTURAL} of ${name}`,
    op: STRUCTURAL,
    args: { structural },
  })),
  { name: GRANT_ROOT, op: GRANT_ROOT, args: {} },
  { name: KEY_TARGET, op: KEY_TARGET, args: {} },
];

const checkpoint = (fields: Scene = {}) => ({
  objectKind: "document",
  objectId: DOCUMENT,
  organizationId: ORGANIZATION,
  epoch: 2,
  manifestHash: hash("c0"),
  ...fields,
});

async function snapshotCases(): Promise<KeyingVectorCase[]> {
  const manifest = await manifestOf(STATE);
  const expectedManifestHash = await manifestHashOf(STATE);
  const held = { state: STATE, manifest, expectedManifestHash };
  const inputs: readonly (readonly [string, Scene])[] = [
    ["a snapshot", held],
    ["a snapshot with no checkpoint", { ...held, localCheckpoint: null }],
    [
      "a snapshot at its checkpoint",
      {
        ...held,
        localCheckpoint: checkpoint({ manifestHash: expectedManifestHash }),
      },
    ],
    [
      "a snapshot beside its checkpoint",
      { ...held, localCheckpoint: checkpoint() },
    ],
    [
      "a snapshot behind its checkpoint",
      { ...held, localCheckpoint: checkpoint({ epoch: 3 }) },
    ],
    [
      "a snapshot ahead of its checkpoint",
      { ...held, localCheckpoint: checkpoint({ epoch: 1 }) },
    ],
    [
      "a snapshot one ahead of its checkpoint",
      {
        ...held,
        localCheckpoint: checkpoint({ epoch: 1, manifestHash: hash("d1") }),
      },
    ],
    [
      "a snapshot with a checkpoint of another document",
      { ...held, localCheckpoint: checkpoint({ objectId: "x" }) },
    ],
    [
      "a snapshot with a checkpoint that is no object",
      { ...held, localCheckpoint: 1 },
    ],
    [
      "a snapshot of another hash",
      { ...held, expectedManifestHash: hash("00") },
    ],
    ["a snapshot of no hash", { ...held, expectedManifestHash: undefined }],
    [
      "a snapshot of a bad state and another hash",
      {
        state: { ...STATE, epoch: 0 },
        manifest,
        expectedManifestHash: hash("00"),
      },
    ],
    [
      "a snapshot of another hash and a bad manifest",
      { ...held, manifest: 1, expectedManifestHash: hash("00") },
    ],
    [
      "a snapshot with a manifest of another epoch",
      { ...held, manifest: { ...manifest, epoch: 3 } },
    ],
    [
      "a snapshot with a manifest of another document",
      { ...held, manifest: { ...manifest, objectId: "x" } },
    ],
    [
      "a snapshot with a manifest that cites a head",
      {
        ...held,
        manifest: {
          ...manifest,
          referencedUserDeviceHeads: [
            {
              userId: "alice",
              userDeviceStateHash: hash("ef"),
              userKeyEpoch: 1,
              keyFingerprint: hash("12"),
            },
          ],
        },
      },
    ],
    [
      "a snapshot with a manifest that cites a bad head",
      { ...held, manifest: { ...manifest, referencedUserDeviceHeads: [1] } },
    ],
    ["a snapshot with a manifest that is no object", { ...held, manifest: 1 }],
    ["a snapshot with no manifest", { ...held, manifest: undefined }],
    [
      "a snapshot with a manifest with an extra key",
      { ...held, manifest: { ...manifest, extra: 1 } },
    ],
    [
      "a snapshot with a bad manifest and a bad checkpoint",
      { ...held, manifest: { ...manifest, epoch: 0 }, localCheckpoint: 1 },
    ],
    [
      "a snapshot with its containers out of order",
      {
        ...held,
        state: {
          ...STATE,
          linkedContainerIds: ["container-second", "container-first"],
        },
      },
    ],
  ];
  return [
    ...inputs.map(([name, input]) => ({
      name: `${SNAPSHOT} of ${name}`,
      op: SNAPSHOT,
      args: { input },
    })),
    ...fieldProbeCases(SNAPSHOT, "state", STATE).map(
      ({ name, args: { state } }) => ({
        name,
        op: SNAPSHOT,
        args: { input: { ...held, state } },
      }),
    ),
  ];
}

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
    [...structuralCases, ...(await snapshotCases())],
    {
      [DERIVE]: (args: { state: DocumentLinkSetManifestState }) =>
        deriveDocumentLinkSetManifest(args.state),
      [STRUCTURAL]: (args: { structural: DocumentLinkSetStructural }) =>
        computeDocumentLinkSetStructuralHash(args.structural),
      [GRANT_ROOT]: () => computeDocumentLinkSetGrantRoot(),
      [KEY_TARGET]: () => computeDocumentLinkSetKeyTargetHash(),
      [SNAPSHOT]: async (args: { input: SnapshotInput }) => {
        const result = await verifyDocumentLinkSetSnapshot(args.input);
        if (!result.ok) throw result.error;
        const { manifest, manifestHash, state, checkpoint } = result.value;
        return { manifest, manifestHash, state, checkpoint };
      },
    },
  );
});
