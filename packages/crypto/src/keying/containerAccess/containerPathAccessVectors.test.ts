import { test } from "bun:test";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  containerParentEdgeEvidence,
  containerPathEvidence,
} from "./containerAccessEvidence";
import {
  ALICE_POLICY,
  CHILD,
  GROUP,
  GROUP_ROOT,
  ROOT,
} from "./containerAccessManifestVectorScenes.testFixtures";
import type { VerifyContainerParentEdgeInput } from "./containerAccessTypes";
import {
  grant,
  groupHead,
  hash,
  policyOf,
  rootState,
  verified,
} from "./containerAccessVectors.testFixtures";
import { assertContainerPathIntegrity } from "./containerParentAuthority";
import { verifyContainerParentEdge } from "./containerParentEdge";
import {
  requireContainerPathUserAccess,
  resolveContainerPathUserAccessLevel,
  resolveContainerStatePathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
} from "./containerPathAccess";

const INTEGRITY = "assertContainerPathIntegrity";
const REQUIRE = "requireContainerPathUserAccess";
const RESOLVE = "resolveContainerPathUserAccessLevel";
const HISTORICAL = "resolveHistoricalContainerPathUserAccessLevel";
const STATES = "resolveContainerStatePathUserAccessLevel";
const EDGE = "verifyContainerParentEdge";

type Path = readonly ReturnType<typeof verified>[];

const rootWith = (fields: Record<string, unknown>) =>
  verified({ ...rootState, ...fields }, "a1");
const childWith = (fields: Record<string, unknown>) =>
  verified({ ...CHILD.state, ...fields }, "a2");

const older = groupHead("group-1", { version: 2, stateHash: hash("a0") });
const LEFT = policyOf(
  GROUP,
  ["bob"],
  [{ state: older, projection: [{ userId: "alice" }], grants: [] }],
);
const olderRoot = rootWith({
  directGrants: [grant("group", "group-1", "write")],
  referencedPrincipalHeads: [older],
  referencedUserDeviceHeads: [],
});

const PATHS: readonly (readonly [string, Path | undefined])[] = [
  ["a root", [ROOT]],
  ["a root and its child", [ROOT, CHILD]],
  ["no containers", []],
  ["no path", undefined],
  ["a child alone", [CHILD]],
  [
    "a root with a parent manifest",
    [rootWith({ parentManifestHash: hash("c1") })],
  ],
  [
    "two organizations",
    [ROOT, childWith({ organizationId: "organization-2" })],
  ],
  [
    "a child of another parent",
    [ROOT, childWith({ parentContainerId: "container-other" })],
  ],
  [
    "a container twice",
    [ROOT, CHILD, childWith({ parentContainerId: CHILD.state.containerId })],
  ],
  ["a root twice", [ROOT, ROOT]],
  [
    "two organizations and a stray child",
    [
      ROOT,
      childWith({
        organizationId: "organization-2",
        parentContainerId: "container-other",
      }),
    ],
  ],
  ["a group's root", [GROUP_ROOT]],
  ["a root that cites an older group state", [olderRoot]],
  ["a group's root and a child", [GROUP_ROOT, CHILD]],
  [
    "a root with levels that are none",
    [
      rootWith({
        directGrants: [
          grant("user", "alice", "owner"),
          grant("user", "bob", ""),
          grant("user", "carol", null),
          1,
        ],
      }),
    ],
  ],
  [
    "a root that grants a user twice",
    [
      rootWith({
        directGrants: [
          grant("user", "alice", "read"),
          grant("user", "alice", "write"),
        ],
      }),
    ],
  ],
  [
    "a root with two heads of one group",
    [
      verified(
        {
          ...GROUP_ROOT.state,
          referencedPrincipalHeads: [
            groupHead("group-1", { version: 9 }),
            GROUP,
          ],
        },
        "a3",
      ),
    ],
  ],
  [
    "a root that grants to a group it does not cite",
    [verified({ ...GROUP_ROOT.state, referencedPrincipalHeads: [] }, "a3")],
  ],
];

const USERS = ["alice", "bob", "mallory"];
const POLICIES: readonly (readonly [string, readonly unknown[]])[] = [
  ["no policies", []],
  ["its member's policy", [ALICE_POLICY]],
  ["a policy its member left", [LEFT]],
];

const question = (
  membershipAt: "current" | "referenced",
  principalPolicies: readonly unknown[],
  userId: string,
) => ({ membershipAt, principalPolicies: principalPolicies as never, userId });

function resolveCases(): KeyingVectorCase[] {
  const cases: KeyingVectorCase[] = [];
  for (const [pathName, path] of PATHS) {
    if (!path) continue;
    for (const [policyName, principalPolicies] of POLICIES) {
      for (const userId of USERS) {
        const name = `${pathName} for ${userId} with ${policyName}`;
        const input = { path, principalPolicies, userId };
        cases.push(
          {
            name: `${RESOLVE} of ${name}`,
            op: RESOLVE,
            args: {
              input,
              crossing: containerPathEvidence(
                path as never,
                question("current", principalPolicies, userId),
              ),
            },
          },
          {
            name: `${HISTORICAL} of ${name}`,
            op: HISTORICAL,
            args: {
              input,
              crossing: containerPathEvidence(
                path as never,
                question("referenced", principalPolicies, userId),
              ),
            },
          },
          {
            name: `${STATES} of ${name}`,
            op: STATES,
            args: {
              input: {
                states: path.map(({ state }) => state),
                principalPolicies,
                userId,
              },
              crossing: containerPathEvidence(
                path.map(({ state }) => ({ state })) as never,
                question("current", principalPolicies, userId),
              ),
            },
          },
        );
      }
    }
  }
  return cases;
}

function requireCases(): KeyingVectorCase[] {
  const cases: KeyingVectorCase[] = [];
  for (const [pathName, path] of PATHS) {
    for (const minimumAccessLevel of ["read", "write", "admin"]) {
      for (const [userId, membershipAt] of [
        ["alice", undefined],
        ["bob", "current"],
        ["alice", "referenced"],
      ] as const) {
        const input = {
          label: "a move",
          minimumAccessLevel,
          membershipAt,
          path,
          principalPolicies: [LEFT],
          userId,
        };
        cases.push({
          name: `${REQUIRE} of ${minimumAccessLevel} on ${pathName} for ${userId} ${membershipAt ?? "by default"}`,
          op: REQUIRE,
          args: {
            input,
            crossing: containerPathEvidence(
              path as never,
              question(membershipAt ?? "current", [LEFT], userId),
            ),
          },
        });
      }
    }
  }
  return cases;
}

const EDGES: readonly (readonly [string, unknown])[] = [
  ["a child and its parent", { child: CHILD, parentHistory: [ROOT] }],
  [
    "a child and its parent's history",
    {
      child: CHILD,
      parentHistory: [
        verified(rootState, "a0"),
        ROOT,
        verified(rootState, "a9"),
      ],
    },
  ],
  ["a root", { child: ROOT, parentHistory: [ROOT] }],
  [
    "a child with an empty parent id",
    { child: childWith({ parentContainerId: "" }), parentHistory: [ROOT] },
  ],
  [
    "a child without a parent manifest",
    { child: childWith({ parentManifestHash: null }), parentHistory: [ROOT] },
  ],
  ["a child without history", { child: CHILD, parentHistory: [] }],
  ["a root without history", { child: ROOT, parentHistory: [] }],
  [
    "a history of another container",
    { child: CHILD, parentHistory: [ROOT, CHILD] },
  ],
  [
    "a history without the cited manifest",
    { child: CHILD, parentHistory: [verified(rootState, "a9")] },
  ],
  [
    "a history of another container without the cited manifest",
    {
      child: CHILD,
      parentHistory: [
        verified({ ...rootState, containerId: "container-other" }, "a9"),
      ],
    },
  ],
];

const cases: KeyingVectorCase[] = [
  ...PATHS.filter(([, path]) => path).map(([name, path]) => ({
    name: `${INTEGRITY} of ${name}`,
    op: INTEGRITY,
    args: {
      label: "a path",
      path,
      crossing: containerPathEvidence(
        path as never,
        question("current", [], "alice"),
      ),
    },
  })),
  ...resolveCases(),
  ...requireCases(),
  ...EDGES.map(([name, input]) => ({
    name: `${EDGE} of ${name}`,
    op: EDGE,
    args: {
      input,
      crossing: containerParentEdgeEvidence(
        input as VerifyContainerParentEdgeInput,
      ),
    },
  })),
];

type Resolve = Parameters<typeof resolveContainerPathUserAccessLevel>[0];

test("container paths answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_path_access.jsonl",
    [
      "assertContainerPathIntegrity, requireContainerPathUserAccess, the three",
      "resolve*ContainerPathUserAccessLevel functions, and",
      "verifyContainerParentEdge. `crossing` is what of the arguments the core",
      "reads.",
      "Recorded from packages/crypto/src/keying/containerAccess at 31c9ea97e,",
      "under Bun 1.4.3.",
    ],
    cases,
    {
      [INTEGRITY]: (args: { path: Resolve["path"]; label: string }) => {
        assertContainerPathIntegrity(args.path, args.label);
        return null;
      },
      [REQUIRE]: (args: {
        input: Parameters<typeof requireContainerPathUserAccess>[0];
      }) => {
        requireContainerPathUserAccess(args.input);
        return null;
      },
      [RESOLVE]: (args: { input: Resolve }) =>
        resolveContainerPathUserAccessLevel(args.input),
      [HISTORICAL]: (args: { input: Resolve }) =>
        resolveHistoricalContainerPathUserAccessLevel(args.input),
      [STATES]: (args: {
        input: Parameters<typeof resolveContainerStatePathUserAccessLevel>[0];
      }) => resolveContainerStatePathUserAccessLevel(args.input),
      [EDGE]: (args: { input: VerifyContainerParentEdgeInput }) => {
        const result = verifyContainerParentEdge(args.input);
        if (!result.ok) throw result.error;
        const {
          childContainerId,
          childManifestHash,
          parentContainerId,
          parentManifestHash,
        } = result.value;
        return {
          childContainerId,
          childManifestHash,
          parentContainerId,
          parentManifestHash,
        };
      },
    },
  );
});
