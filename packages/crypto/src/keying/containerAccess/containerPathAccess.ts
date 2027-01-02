import { principalPolicyEntryForReference } from "../principalPolicy/principalPolicyReference";
import type {
  PrincipalPolicyAuthorization,
  ReferencedPrincipalHead,
} from "../principalPolicy/principalPolicyTypes";
import type {
  ContainerAccessLevel,
  ContainerAccessManifestState,
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { assertContainerPathIntegrity } from "./containerParentAuthority";

/*
 * These helpers are synchronous and run in loops, and one call into
 * `@tearleads/core` costs many times what they do, so they keep a TypeScript
 * implementation. The rules are the core's (`keying/container/grants/path.rs`),
 * which `verifyContainerAccessManifest` runs; `containerPathAccessParity.test.ts`
 * holds this file to them for any path, policies, and user.
 */

function containerAccessLevelRank(accessLevel: ContainerAccessLevel): number {
  if (accessLevel === "admin") {
    return 3;
  }

  if (accessLevel === "write") {
    return 2;
  }

  return 1;
}

function mergeContainerAccessLevel(
  current: ContainerAccessLevel | null,
  incoming: ContainerAccessLevel,
): ContainerAccessLevel {
  if (
    current === null ||
    containerAccessLevelRank(incoming) > containerAccessLevelRank(current)
  ) {
    return incoming;
  }

  return current;
}

export function principalPolicyMatchesReference(input: {
  readonly policy: PrincipalPolicyAuthorization;
  readonly reference: ReferencedPrincipalHead;
}): boolean {
  return principalPolicyEntryForReference(input) !== undefined;
}

export function grantAccessLevelForUser(input: {
  readonly grant: ContainerDirectGrant;
  readonly membershipAt: "current" | "referenced";
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly state: Pick<
    ContainerAccessManifestState,
    "referencedPrincipalHeads"
  >;
  readonly userId: string;
}): ContainerAccessLevel | null {
  if (input.grant.subjectType === "user") {
    return input.grant.subjectId === input.userId
      ? input.grant.accessLevel
      : null;
  }

  const referencedHead = input.state.referencedPrincipalHeads.find(
    (principalHead) =>
      principalHead.principalType === input.grant.subjectType &&
      principalHead.principalId === input.grant.subjectId,
  );

  if (!referencedHead) {
    return null;
  }

  const verifiedPolicy = input.principalPolicies.find((policy) =>
    principalPolicyMatchesReference({ policy, reference: referencedHead }),
  );
  if (!verifiedPolicy) {
    return null;
  }
  const projection =
    input.membershipAt === "current"
      ? verifiedPolicy.projection
      : principalPolicyEntryForReference({
          policy: verifiedPolicy,
          reference: referencedHead,
        })?.projection;

  return projection?.some((member) => member.userId === input.userId)
    ? input.grant.accessLevel
    : null;
}

function resolveContainerPathUserAccessLevelAt(input: {
  readonly membershipAt: "current" | "referenced";
  readonly path: readonly Pick<VerifiedContainerAccessManifest, "state">[];
  readonly principalPolicies?: readonly PrincipalPolicyAuthorization[];
  readonly userId: string;
}): ContainerAccessLevel | null {
  let accessLevel: ContainerAccessLevel | null = null;

  for (const containerManifest of input.path) {
    for (const grant of containerManifest.state.directGrants) {
      const grantAccessLevel = grantAccessLevelForUser({
        grant,
        membershipAt: input.membershipAt,
        principalPolicies: input.principalPolicies ?? [],
        state: containerManifest.state,
        userId: input.userId,
      });

      if (grantAccessLevel) {
        accessLevel = mergeContainerAccessLevel(accessLevel, grantAccessLevel);
      }
    }
  }

  return accessLevel;
}

/**
 * Resolves a user's highest effective container access level across a
 * root-to-target verified manifest path using `"current"` principal-policy
 * membership.
 *
 * Fails closed synchronously via {@link assertContainerPathIntegrity} (labeled
 * `"container authorization"`) before folding grants; see that helper for the
 * exact check precedence (`missing_dependency` on non-root start, then
 * per-entry `object_mismatch` before `missing_dependency`). Returns `null` for
 * an empty path or when no grant reaches `userId`, and accepts honest F1
 * ancestor advancement.
 *
 * @throws {KeyingVerificationError} Synchronous fail-closed refusal (`missing_dependency`
 *   or `object_mismatch`) when `input.path` fails topology validation.
 */
export function resolveContainerPathUserAccessLevel(
  input: Omit<
    Parameters<typeof resolveContainerPathUserAccessLevelAt>[0],
    "membershipAt" | "path"
  > & { readonly path: readonly VerifiedContainerAccessManifest[] },
): ContainerAccessLevel | null {
  assertContainerPathIntegrity(input.path, "container authorization");
  return resolveContainerPathUserAccessLevelAt({
    ...input,
    membershipAt: "current",
  });
}

/**
 * Resolves a user's highest effective container access level across a
 * root-to-target verified manifest path using `"referenced"` (historical)
 * principal-policy membership at the principal heads each manifest cites.
 *
 * Fails closed synchronously via {@link assertContainerPathIntegrity} (labeled
 * `"historical container authorization"`) before folding grants; see that
 * helper for the exact check precedence. Returns `null` for an empty path or
 * when no historical grant reaches `userId`, and accepts honest F1 ancestor
 * advancement.
 *
 * @throws {KeyingVerificationError} Synchronous fail-closed refusal (`missing_dependency`
 *   or `object_mismatch`) when `input.path` fails topology validation.
 */
export function resolveHistoricalContainerPathUserAccessLevel(
  input: Omit<
    Parameters<typeof resolveContainerPathUserAccessLevelAt>[0],
    "membershipAt" | "path"
  > & { readonly path: readonly VerifiedContainerAccessManifest[] },
): ContainerAccessLevel | null {
  assertContainerPathIntegrity(
    input.path,
    "historical container authorization",
  );
  return resolveContainerPathUserAccessLevelAt({
    ...input,
    membershipAt: "referenced",
  });
}
