import { test } from "bun:test";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { containerPathEvidence } from "./containerAccessEvidence";
import {
  ALICE_POLICY,
  CHILD,
  GROUP,
  GROUP_ROOT,
  ROOT,
} from "./containerAccessManifestVectorScenes.testFixtures";
import {
  grant,
  groupHead,
  hash,
  policyOf,
  rootState,
  verified,
} from "./containerAccessVectors.testFixtures";
import { assertContainerPathIntegrity } from "./containerParentAuthority";
import {
  resolveContainerPathUserAccessLevel,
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
              crossing: containerPathEvidence(path as never),
            },
          },
          {
            name: `${HISTORICAL} of ${name}`,
            op: HISTORICAL,
            args: {
              input,
              crossing: containerPathEvidence(path as never),
            },
          },
        );
      }
    }
  }
  return cases;
}

const cases: KeyingVectorCase[] = [
  ...PATHS.filter(([, path]) => path).map(([name, path]) => ({
    name: `${INTEGRITY} of ${name}`,
    op: INTEGRITY,
    args: {
      label: "a path",
      path,
      crossing: containerPathEvidence(path as never),
    },
  })),
  ...resolveCases(),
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
      [RESOLVE]: (args: { input: Resolve }) =>
        resolveContainerPathUserAccessLevel(args.input),
      [HISTORICAL]: (args: { input: Resolve }) =>
        resolveHistoricalContainerPathUserAccessLevel(args.input),
    },
    { ignoreCrossing: true, coreOnly: [REQUIRE, STATES, EDGE] },
  );
});
