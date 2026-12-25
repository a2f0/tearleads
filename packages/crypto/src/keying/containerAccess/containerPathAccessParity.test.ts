import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { encodeArtifactJson } from "../core/artifactJson";
import { KeyingVerificationError } from "../core/verificationError";
import { principalPolicyDirectoryEvidence } from "../principalPolicy/principalPolicyCrossingLookup";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import { containerPathEvidence } from "./containerAccessEvidence";
import type {
  ContainerAccessLevel,
  VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { groupHead, hash } from "./containerAccessVectors.testFixtures";
import { assertContainerPathIntegrity } from "./containerParentAuthority";
import {
  requireContainerPathUserAccess,
  resolveContainerPathUserAccessLevel,
  resolveContainerStatePathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
} from "./containerPathAccess";
import {
  answerContainerPathGrants,
  PATH_BOUND,
  resolveContainerPathAccessInCore,
} from "./containerPathCrossing";

/*
 * The synchronous path helpers keep a TypeScript implementation: an RPC for
 * each call costs 27 times what they do or more, and they run in loops. The
 * rules are the core's (`keying/container/grants/path.rs`), and this test
 * holds the TypeScript to them: for any path, policies, and user, both give
 * the same answer or the same refusal.
 */

const RUNS = 300;

const USERS = ["user-1", "user-2", "user-3"];
const GROUPS = ["group-1", "group-2"];
const LEVELS: readonly ContainerAccessLevel[] = ["read", "write", "admin"];
const CONTAINERS = ["container-1", "container-2", "container-3"];

const memberArb = fc
  .subarray(USERS)
  .map((ids) => ids.map((userId) => ({ userId })));

/** A group's policy at version 2 that retains version 1, each with members. */
const policyArb = (principalId: string) =>
  fc.record({ now: memberArb, before: memberArb }).map(({ now, before }) => {
    const head = groupHead(principalId, { version: 2 });
    const earlier = groupHead(principalId, {
      version: 1,
      stateHash: hash("a0"),
    });
    return {
      ...head,
      state: head,
      projection: now,
      grants: [],
      history: [{ state: earlier, projection: before, grants: [] }],
    };
  });

const grantArb = fc.oneof(
  fc.record({
    subjectType: fc.constant("user"),
    subjectId: fc.constantFrom(...USERS),
    accessLevel: fc.constantFrom(...LEVELS),
  }),
  fc.record({
    subjectType: fc.constant("group"),
    subjectId: fc.constantFrom(...GROUPS),
    accessLevel: fc.constantFrom(...LEVELS),
  }),
);

const headArb = fc
  .record({
    principalId: fc.constantFrom(...GROUPS),
    version: fc.constantFrom(1, 2, 3),
  })
  .map(({ principalId, version }) =>
    groupHead(principalId, {
      version,
      stateHash: version === 1 ? hash("a0") : hash("ab"),
    }),
  );

/**
 * A path that is mostly sound: each container usually names the one before
 * it as its parent, and now and then another, none, or another organization.
 */
const pathArb = fc
  .array(
    fc.record({
      containerId: fc.constantFrom(...CONTAINERS),
      organizationId: fc.constantFrom(
        "organization-1",
        "organization-1",
        "organization-2",
      ),
      parent: fc.constantFrom(
        "previous",
        "previous",
        "previous",
        "none",
        "other",
      ),
      parentManifestHash: fc.constantFrom(null, hash("c1")),
      directGrants: fc.array(grantArb, { maxLength: 4 }),
      referencedPrincipalHeads: fc.array(headArb, { maxLength: 3 }),
    }),
    { maxLength: 4 },
  )
  .map((entries) =>
    entries.map(({ parent, ...state }, index) => ({
      manifestHash: hash("a1"),
      state: {
        ...state,
        systemSlot: null,
        parentContainerId:
          parent === "none"
            ? null
            : parent === "other"
              ? "container-9"
              : (entries[index - 1]?.containerId ?? null),
      },
    })),
  );

const caseArb = fc.record({
  path: pathArb,
  policies: fc.tuple(policyArb("group-1"), policyArb("group-2")),
  userId: fc.constantFrom(...USERS),
  minimumAccessLevel: fc.constantFrom(...LEVELS),
  membershipAt: fc.constantFrom("current" as const, "referenced" as const),
});

/** An answer or the refusal in its place, as one comparable value. */
function outcomeOf(run: () => unknown): unknown {
  try {
    return { answer: run() ?? null };
  } catch (error) {
    if (!(error instanceof KeyingVerificationError)) throw error;
    return { code: error.code, message: error.message };
  }
}

test("property: the TypeScript path helpers answer as the core's path rules do", async () => {
  await fc.assert(
    fc.property(
      caseArb,
      ({ membershipAt, minimumAccessLevel, userId, ...plan }) => {
        const path = plan.path as unknown as VerifiedContainerAccessManifest[];
        const principalPolicies =
          plan.policies as unknown as PrincipalPolicyAuthorization[];
        const pathEvidence = containerPathEvidence(path) ?? [];
        const policiesArtifact = (at: "current" | "referenced") => {
          const dir = principalPolicyDirectoryEvidence(principalPolicies, at);
          return dir === undefined
            ? undefined
            : encodeArtifactJson(dir, PATH_BOUND);
        };
        const inCore = (
          at: "current" | "referenced",
          label?: string,
          minimum?: ContainerAccessLevel,
        ) =>
          outcomeOf(
            () =>
              resolveContainerPathAccessInCore({
                path: pathEvidence,
                userId,
                label,
                minimumAccessLevel: minimum,
                principalPolicies: policiesArtifact(at),
              }).level,
          );
        const held = (outcome: unknown) =>
          outcome && typeof outcome === "object" && "answer" in outcome
            ? { answer: null }
            : outcome;

        expect(
          outcomeOf(() => assertContainerPathIntegrity(path, "a path")),
        ).toEqual(held(inCore("current", "a path")));
        expect(
          outcomeOf(() =>
            resolveContainerPathUserAccessLevel({
              path,
              principalPolicies,
              userId,
            }),
          ),
        ).toEqual(inCore("current", "container authorization"));
        expect(
          outcomeOf(() =>
            resolveHistoricalContainerPathUserAccessLevel({
              path,
              principalPolicies,
              userId,
            }),
          ),
        ).toEqual(inCore("referenced", "historical container authorization"));
        expect(
          outcomeOf(() =>
            resolveContainerStatePathUserAccessLevel({
              states: path.map(({ state }) => state),
              principalPolicies,
              userId,
            }),
          ),
        ).toEqual(inCore("current"));
        expect(
          outcomeOf(() =>
            requireContainerPathUserAccess({
              label: "a move",
              membershipAt,
              minimumAccessLevel,
              path,
              principalPolicies,
              userId,
            }),
          ),
        ).toEqual(held(inCore(membershipAt, "a move", minimumAccessLevel)));

        // A path whose grants the core answered first is read the same.
        const answered = answerContainerPathGrants(pathEvidence, {
          membershipAt,
          principalPolicies,
          userId,
        });
        expect(
          outcomeOf(
            () =>
              resolveContainerPathAccessInCore({ path: answered, userId })
                .level,
          ),
        ).toEqual(inCore(membershipAt));
      },
    ),
    { numRuns: RUNS },
  );
});
