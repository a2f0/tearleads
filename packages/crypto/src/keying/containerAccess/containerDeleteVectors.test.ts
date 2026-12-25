import { expect, test } from "bun:test";
import { expectVerifierVectorFile } from "../core/keyingVectors.testFixtures";
import type { KeyingVerificationCode } from "../core/verificationError";
import {
  CHILD,
  eventOf,
  FIRST,
  FOREIGN,
  FORMER_MEMBER_POLICY,
  GROUPED,
  READER,
  type Scene,
  SECOND,
} from "../documentAccess/documentAccessVectors.testFixtures";
import {
  grant,
  groupHead,
  hash,
  policyOf,
  SLOT,
  verified,
} from "./containerAccessVectors.testFixtures";
import {
  containerDeleteEvidence,
  type VerifyContainerDeleteEventInput,
  verifyContainerDeleteEvent,
} from "./containerDelete";

const OP = "verifyContainerDeleteEvent";

interface Manifest {
  readonly state: { readonly containerId: string };
  readonly manifestHash: string;
}

const childOf = (parent: Manifest, byte: string, fields: Scene = {}) =>
  verified(
    {
      ...CHILD.state,
      containerId: `container-${byte}`,
      parentContainerId: parent.state.containerId,
      parentManifestHash: parent.manifestHash,
      directGrants: [],
      ...fields,
    },
    byte,
  );

const GRANDCHILD = childOf(CHILD, "b1");
const TEAM = groupHead("group-1");
const TEAM_ROOT = verified(
  {
    ...GROUPED.state,
    directGrants: [grant("group", "group-1", "admin")],
    referencedPrincipalHeads: [TEAM],
  },
  "b2",
);
const TEAM_CHILD = childOf(TEAM_ROOT, "b3");

/** The deletion of the last container of `path`, by `alice`. */
const deletion = (
  path: readonly Manifest[],
  {
    body = {},
    event = {},
    input = {},
  }: { body?: Scene; event?: Scene; input?: Scene } = {},
): Scene => {
  const hashes = path.map(({ manifestHash }) => manifestHash);
  const containerId = path.at(-1)?.state.containerId;
  return {
    event: eventOf(
      {
        eventType: "container.delete",
        authorizingContainerManifestHashes: hashes,
        ...body,
      },
      {
        eventType: "container.delete",
        objectKind: "container",
        objectId: containerId,
        previousManifestHash: hashes.at(-1),
        dependencyManifestHashes: [...hashes].sort(),
        ...event,
      },
    ),
    authorizingContainerPath: path,
    expectedContainerId: containerId,
    ...input,
  };
};

const PATH = [FIRST, CHILD] as const;
const HASHES = PATH.map(({ manifestHash }) => manifestHash);

/** What the verifier must answer: a refusal's code, or nothing if it accepts. */
const REFUSALS: Readonly<Record<string, KeyingVerificationCode>> = {
  "a folder by somebody who was never in its group": "unauthorized",
  "a folder whose group is not known": "unauthorized",
  "a signer who may only write": "unauthorized",
  "a signer who is not granted": "unauthorized",
  "a signer who may only read": "unauthorized",
  "a root": "invalid_domain",
  "a folder with a system slot": "invalid_domain",
  "another folder than the expected one": "object_mismatch",
  "no expected folder": "object_mismatch",
  "a folder that its path does not end at": "object_mismatch",
  "an event on a document": "invalid_domain",
  "an event of another type": "invalid_domain",
  "a body of another type": "invalid_domain",
  "a body with another field": "invalid_shape",
  "a body without a path": "invalid_shape",
  "an empty path": "missing_dependency",
  "a path that names a state twice": "duplicate_entry",
  "a path that names no hash": "hash_mismatch",
  "an older state than its path ends at": "stale_predecessor",
  "no state before it": "stale_predecessor",
  "an event that cites less than its path": "missing_dependency",
  "an event that cites more than its path": "missing_dependency",
  "a path that was not handed over": "missing_dependency",
  "a path without its root": "missing_dependency",
  "a path through another state of the root": "missing_dependency",
  "a longer path than the signed one": "missing_dependency",
  "a shorter path than the signed one": "missing_dependency",
  "a path with a gap": "missing_dependency",
  "a path that loops back to its root": "missing_dependency",
  "a path through another organization": "object_mismatch",
  "an event of another organization": "object_mismatch",
};

const SCENES: readonly (readonly [string, Scene])[] = [
  ["a folder below a root", deletion(PATH)],
  [
    "a folder whose own grant makes the signer an admin",
    deletion([
      READER,
      childOf(READER, "b8", {
        directGrants: [grant("user", "alice", "admin")],
      }),
    ]),
  ],
  ["a folder two levels down", deletion([...PATH, GRANDCHILD])],
  [
    "a folder by a member of its group",
    deletion([TEAM_ROOT, TEAM_CHILD], {
      input: { principalPolicies: [policyOf(TEAM, ["alice"])] },
    }),
  ],
  [
    "a folder by somebody who left its group later",
    deletion([TEAM_ROOT, TEAM_CHILD], {
      input: { principalPolicies: [FORMER_MEMBER_POLICY] },
    }),
  ],
  [
    "a folder by somebody who was never in its group",
    deletion([TEAM_ROOT, TEAM_CHILD], {
      input: { principalPolicies: [policyOf(TEAM, ["bob"])] },
    }),
  ],
  [
    "a folder whose group is not known",
    deletion([TEAM_ROOT, TEAM_CHILD], { input: { principalPolicies: [] } }),
  ],
  [
    "a signer who may only write",
    deletion(PATH, { event: { signerUserId: "bob" } }),
  ],
  [
    "a signer who is not granted",
    deletion(PATH, { event: { signerUserId: "mallory" } }),
  ],
  ["a signer who may only read", deletion([READER, childOf(READER, "b4")])],
  ["a root", deletion([FIRST])],
  [
    "a folder with a system slot",
    deletion([FIRST, childOf(FIRST, "b5", { systemSlot: SLOT })]),
  ],
  [
    "a folder below one with a system slot",
    (() => {
      const slot = childOf(FIRST, "b5", { systemSlot: SLOT });
      return deletion([FIRST, slot, childOf(slot, "b6")]);
    })(),
  ],
  [
    "another folder than the expected one",
    deletion(PATH, { input: { expectedContainerId: "container-second" } }),
  ],
  [
    "no expected folder",
    deletion(PATH, { input: { expectedContainerId: undefined } }),
  ],
  [
    "a folder that its path does not end at",
    deletion(PATH, {
      event: { objectId: "container-second" },
      input: { expectedContainerId: "container-second" },
    }),
  ],
  [
    "an event on a document",
    deletion(PATH, { event: { objectKind: "document" } }),
  ],
  [
    "an event of another type",
    deletion(PATH, { event: { eventType: "document.purge" } }),
  ],
  [
    "a body of another type",
    deletion(PATH, { body: { eventType: "container.revoke" } }),
  ],
  [
    "a body with another field",
    deletion(PATH, { body: { containerId: CHILD.state.containerId } }),
  ],
  [
    "a body without a path",
    deletion(PATH, { body: { authorizingContainerManifestHashes: undefined } }),
  ],
  [
    "an empty path",
    deletion(PATH, { body: { authorizingContainerManifestHashes: [] } }),
  ],
  [
    "a path that names a state twice",
    deletion(PATH, {
      body: {
        authorizingContainerManifestHashes: [HASHES[0], HASHES[0], HASHES[1]],
      },
    }),
  ],
  [
    "a path that names no hash",
    deletion(PATH, {
      body: { authorizingContainerManifestHashes: ["root", HASHES[1]] },
    }),
  ],
  [
    "an older state than its path ends at",
    deletion(PATH, { event: { previousManifestHash: hash("0f") } }),
  ],
  [
    "no state before it",
    deletion(PATH, { event: { previousManifestHash: null } }),
  ],
  [
    "an event that cites less than its path",
    deletion(PATH, { event: { dependencyManifestHashes: [HASHES[1]] } }),
  ],
  [
    "an event that cites more than its path",
    deletion(PATH, {
      event: { dependencyManifestHashes: [...HASHES, hash("ff")].sort() },
    }),
  ],
  [
    "a path that was not handed over",
    deletion(PATH, { input: { authorizingContainerPath: [] } }),
  ],
  [
    "a path without its root",
    deletion([CHILD, GRANDCHILD], {
      input: { authorizingContainerPath: [CHILD, GRANDCHILD] },
    }),
  ],
  [
    "a path through another state of the root",
    deletion(PATH, {
      input: {
        authorizingContainerPath: [
          { ...FIRST, manifestHash: hash("0a") },
          CHILD,
        ],
      },
    }),
  ],
  [
    "a longer path than the signed one",
    deletion(PATH, {
      input: { authorizingContainerPath: [...PATH, GRANDCHILD] },
    }),
  ],
  [
    "a shorter path than the signed one",
    deletion([...PATH, GRANDCHILD], {
      input: { authorizingContainerPath: PATH },
    }),
  ],
  ["a path with a gap", deletion([SECOND, CHILD])],
  [
    "a path that loops back to its root",
    deletion([
      FIRST,
      CHILD,
      childOf(CHILD, "b7", { containerId: FIRST.state.containerId }),
    ]),
  ],
  ["a path through another organization", deletion([FOREIGN, CHILD])],
  [
    "an event of another organization",
    deletion(PATH, { event: { organizationId: "organization-2" } }),
  ],
];

function containerDeleteCrossing(input: VerifyContainerDeleteEventInput) {
  return { body: input.event.body, evidence: containerDeleteEvidence(input) };
}

test("only an admin's signed path deletes a folder", async () => {
  const names = SCENES.map(([name]) => name);
  expect(Object.keys(REFUSALS).filter((name) => !names.includes(name))).toEqual(
    [],
  );
  for (const [name, scene] of SCENES) {
    const input = scene as unknown as VerifyContainerDeleteEventInput;
    const result = await verifyContainerDeleteEvent(input);
    expect([name, result.ok ? undefined : result.error.code]).toEqual([
      name,
      REFUSALS[name],
    ]);
  }
});

test("container delete events answer as their recorded vectors say", async () => {
  await expectVerifierVectorFile<VerifyContainerDeleteEventInput>(
    "container/container_delete.jsonl",
    [
      "verifyContainerDeleteEvent, which answers true for an event it accepts.",
      "`input` is what the verifier is handed and `crossing` what of it the",
      "core reads.",
      "Recorded from the core itself: no TypeScript verified this event before.",
    ],
    OP,
    SCENES,
    containerDeleteCrossing,
    verifyContainerDeleteEvent,
  );
});
