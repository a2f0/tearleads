import { test } from "bun:test";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  normalizeIdentityStateHead,
  verifyAccessManifestLocalCheckpoint,
  verifyIdentityStateCheckpoint,
} from "./checkpoints";

const HEAD = "normalizeIdentityStateHead";
const IDENTITY = "verifyIdentityStateCheckpoint";
const LOCAL = "verifyAccessManifestLocalCheckpoint";

type IdentityInput = Parameters<typeof verifyIdentityStateCheckpoint>[0];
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

const identityHead = (version: number, previous: string | null = null) => ({
  identityId: "identity-1",
  version,
  stateHash: hash(`a${version}`),
  previousStateHash: previous,
});

const head = identityHead(1);
const identityCheckpoint = {
  identityId: "identity-1",
  version: 1,
  stateHash: hash("a1"),
};

const HEADS: readonly (readonly [string, unknown])[] = [
  ["a first head", head],
  ["a later head", identityHead(2, hash("a1"))],
  [
    "a head with its keys in another order",
    Object.fromEntries(Object.entries(head).reverse()),
  ],
  ["a version past the safe integers", { ...head, version: 2 ** 53 }],
  ["an id with a lone surrogate", { ...head, identityId: "i\ud800" }],
  ["a head with an extra key", { ...head, extra: 1 }],
  ["nothing", undefined],
  ["an array", [head]],
];

const second = identityHead(2, hash("a1"));
const third = identityHead(3, hash("a2"));
const fourth = identityHead(4, hash("a3"));

const IDENTITY_INPUTS: readonly (readonly [string, unknown])[] = [
  ["a head and no checkpoint", { head }],
  ["a head at its checkpoint", { head, localCheckpoint: identityCheckpoint }],
  [
    "a head at its checkpoint with predecessors that are not heads",
    { head, localCheckpoint: identityCheckpoint, checkpointPredecessors: [1] },
  ],
  ["the next head", { head: second, localCheckpoint: identityCheckpoint }],
  [
    "a head two ahead without its predecessor",
    { head: third, localCheckpoint: identityCheckpoint },
  ],
  [
    "a head two ahead with its predecessor",
    {
      head: third,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [second],
    },
  ],
  [
    "a head three ahead",
    {
      head: fourth,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [second, third],
    },
  ],
  [
    "predecessors out of order",
    {
      head: fourth,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [third, second],
    },
  ],
  [
    "a predecessor of another identity",
    {
      head: third,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [{ ...second, identityId: "identity-2" }],
    },
  ],
  [
    "a predecessor on another branch",
    {
      head: third,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [{ ...second, previousStateHash: hash("ff") }],
    },
  ],
  [
    "a predecessor that is no head, after one of another identity",
    {
      head: fourth,
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [{ ...second, identityId: "identity-2" }, 1],
    },
  ],
  [
    "a head that does not extend its predecessor",
    {
      head: { ...third, previousStateHash: hash("ff") },
      localCheckpoint: identityCheckpoint,
      checkpointPredecessors: [second],
    },
  ],
  [
    "a head of another identity",
    {
      head: { ...second, identityId: "identity-2" },
      localCheckpoint: identityCheckpoint,
    },
  ],
  [
    "an older head",
    { head, localCheckpoint: { ...identityCheckpoint, version: 2 } },
  ],
  [
    "another head at the checkpoint's version",
    { head, localCheckpoint: { ...identityCheckpoint, stateHash: hash("ff") } },
  ],
  [
    "an older head of another identity",
    {
      head: { ...head, identityId: "identity-2" },
      localCheckpoint: { ...identityCheckpoint, version: 2 },
    },
  ],
  [
    "a bad head and a bad checkpoint",
    { head: { ...head, version: 0 }, localCheckpoint: { identityId: 1 } },
  ],
  [
    "an identity with a lone surrogate at its checkpoint",
    {
      head: { ...head, identityId: "i\ud800" },
      localCheckpoint: { ...identityCheckpoint, identityId: "i\ud800" },
    },
  ],
  [
    "identities that differ by a lone surrogate",
    {
      head: { ...head, identityId: "i\ud800" },
      localCheckpoint: { ...identityCheckpoint, identityId: "i\udc00" },
    },
  ],
  ...FALSY_AND_NOT_OBJECTS.map(
    ([name, localCheckpoint]) =>
      [`a checkpoint that is ${name}`, { head, localCheckpoint }] as const,
  ),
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
  ...HEADS.map(([name, value]) => ({
    name: `${HEAD} of ${name}`,
    op: HEAD,
    args: { value },
  })),
  ...fieldProbeCases(HEAD, "value", head),
  ...IDENTITY_INPUTS.map(([name, input]) => ({
    name: `${IDENTITY} of ${name}`,
    op: IDENTITY,
    args: { input },
  })),
  ...fieldProbeCases(IDENTITY, "localCheckpoint", identityCheckpoint).map(
    (probe) => ({ ...probe, args: { input: { head: second, ...probe.args } } }),
  ),
  ...LOCAL_INPUTS.map(([name, input]) => ({
    name: `${LOCAL} of ${name}`,
    op: LOCAL,
    args: { input },
  })),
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
      "Recorded from packages/crypto/src/keying/access at 30a318fc7,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [HEAD]: (args: { value: unknown }) =>
        normalizeIdentityStateHead(args.value),
      [IDENTITY]: async (args: { input: IdentityInput }) => {
        const result = await verifyIdentityStateCheckpoint(args.input);
        if (!result.ok) throw result.error;
        const { identityId, version, stateHash, checkpoint } = result.value;
        return {
          identityId,
          version,
          stateHash,
          head: result.value.head,
          checkpoint,
        };
      },
      // The check answers nothing; a vector records that it accepted.
      [LOCAL]: (args: { input: LocalInput }) => {
        verifyAccessManifestLocalCheckpoint(args.input);
        return true;
      },
    },
  );
});
