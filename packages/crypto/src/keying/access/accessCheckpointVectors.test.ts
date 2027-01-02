import { test } from "bun:test";
import {
  fieldProbeCases,
  namedCases,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  recordedFrom,
} from "../core/keyingVectors.testFixtures";
import { verifyAccessManifestLocalCheckpoint } from "./checkpoints";

const HEAD = "normalizeIdentityStateHead";
const IDENTITY = "verifyIdentityStateCheckpoint";
const LOCAL = "verifyAccessManifestLocalCheckpoint";

type LocalInput = Parameters<typeof verifyAccessManifestLocalCheckpoint>[0];

const hash = (byte: string) => byte.repeat(32);

/** What `!localCheckpoint` skips, and what it does not that is no object. */
const FALSY_AND_NOT_OBJECTS: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["zero", 0],
  ["negative zero", -0],
  ["an empty string", ""],
  ["false", false],
  ["not a number", Number.NaN],
  ["one", 1],
  ["a string", "text"],
  ["an empty array", []],
  ["true", true],
  ["a map", new Map()],
];

const link = (epoch: number, previousManifestHash: string | null) => ({
  objectKind: "container",
  objectId: "container-1",
  organizationId: "organization-1",
  epoch,
  manifestHash: hash(`b${epoch}`),
  previousManifestHash,
});

/** A verified manifest as the checkpoint check reads one. */
const evidence = (epoch: number, previous: string | null, extra = {}) => {
  const { previousManifestHash, ...checkpoint } = link(epoch, previous);
  return {
    checkpoint: { ...checkpoint, ...extra },
    manifest: { previousManifestHash },
  };
};

const { previousManifestHash: _, ...localCheckpoint } = link(1, null);
const current = link(2, hash("b1"));
const far = link(4, hash("b3"));
const path = [evidence(2, hash("b1")), evidence(3, hash("b2"))];

const LOCAL_INPUTS: readonly (readonly [string, unknown])[] = [
  ["no checkpoint", { current }],
  ["a manifest at its checkpoint", { current: link(1, null), localCheckpoint }],
  ["the next manifest", { current, localCheckpoint }],
  [
    "a manifest three ahead without its path",
    { current: far, localCheckpoint },
  ],
  [
    "a manifest three ahead",
    { current: far, localCheckpoint, checkpointPredecessors: path },
  ],
  [
    "a path out of order",
    {
      current: far,
      localCheckpoint,
      checkpointPredecessors: [path[1], path[0]],
    },
  ],
  [
    "a path through another container",
    {
      current: far,
      localCheckpoint,
      checkpointPredecessors: [
        path[0],
        evidence(3, hash("b2"), { objectId: "container-2" }),
      ],
    },
  ],
  [
    "a path through another organization and kind",
    {
      current: far,
      localCheckpoint,
      checkpointPredecessors: [
        evidence(2, hash("b1"), { organizationId: "o", objectKind: "blob" }),
      ],
    },
  ],
  [
    "a path on another branch",
    {
      current: far,
      localCheckpoint,
      checkpointPredecessors: [path[0], evidence(3, hash("ff"))],
    },
  ],
  [
    "a path that the manifest does not extend",
    {
      current: { ...far, previousManifestHash: hash("ff") },
      localCheckpoint,
      checkpointPredecessors: path,
    },
  ],
  [
    "a first manifest ahead of its checkpoint",
    { current: link(2, null), localCheckpoint },
  ],
  [
    "a path longer than the gap",
    {
      current,
      localCheckpoint,
      checkpointPredecessors: [evidence(2, hash("b1"))],
    },
  ],
  [
    "a manifest of another container",
    { current: { ...current, objectId: "container-2" }, localCheckpoint },
  ],
  [
    "a manifest of another kind, older",
    {
      current: { ...link(1, null), objectKind: "document" },
      localCheckpoint: { ...localCheckpoint, epoch: 2 },
    },
  ],
  [
    "an older manifest",
    {
      current: link(1, null),
      localCheckpoint: { ...localCheckpoint, epoch: 2 },
    },
  ],
  [
    "another manifest at the checkpoint's epoch",
    {
      current: { ...link(1, null), manifestHash: hash("ff") },
      localCheckpoint,
    },
  ],
  [
    "a path that is not read at the checkpoint's epoch",
    {
      current: link(1, null),
      localCheckpoint,
      checkpointPredecessors: [evidence(9, null, { objectId: "x" })],
    },
  ],
  ...FALSY_AND_NOT_OBJECTS.map(
    ([name, probe]) =>
      [
        `a checkpoint that is ${name}`,
        { current, localCheckpoint: probe },
      ] as const,
  ),
];

const cases: KeyingVectorCase[] = [
  ...namedCases(LOCAL, LOCAL_INPUTS, (input) => ({ input })),
  ...fieldProbeCases(LOCAL, "localCheckpoint", localCheckpoint).map(
    (probe) => ({ ...probe, args: { input: { current, ...probe.args } } }),
  ),
];

test("checkpoints answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/access_checkpoints.jsonl",
    [
      "normalizeIdentityStateHead, verifyIdentityStateCheckpoint, and",
      "verifyAccessManifestLocalCheckpoint.",
      ...recordedFrom("access", "30a318fc7"),
    ],
    cases,
    {
      // The check answers nothing; a vector records that it accepted.
      [LOCAL]: (args: { input: LocalInput }) => {
        verifyAccessManifestLocalCheckpoint(args.input);
        return true;
      },
    },
    { coreOnly: [HEAD, IDENTITY] },
  );
});
