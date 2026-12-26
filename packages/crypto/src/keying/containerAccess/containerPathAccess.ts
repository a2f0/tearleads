import { throwVerification } from "../core/shared";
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
 * Resolves a user's highest effective container access level across a root-to-target
 * verified manifest path using `"current"` principal-policy membership.
 *
 * Fails closed synchronously via {@link assertContainerPathIntegrity} (labeled
 * `"container authorization"`) before folding grants, in exact precedence order:
 * 1. Non-root start (`path[0]` has non-null parent id or hash) ->
 *    `KeyingVerificationError("missing_dependency", "container authorization path must start at a root")`.
 * 2. Per-entry cross-organization check ->
 *    `KeyingVerificationError("object_mismatch", "container authorization path crosses organizations")`.
 * 3. Per-entry duplicate container id, cycle, or parent-id gap ->
 *    `KeyingVerificationError("missing_dependency", "container authorization path is not contiguous")`.
 *
 * Returns `null` for an empty path or when no grant reaches `userId`. Accepts
 * honest ancestor advancement (F1) where a descendant cites an older ancestor
 * manifest hash. Unlike {@link resolveContainerStatePathUserAccessLevel}, this
 * function enforces path topology and throws on malformed paths.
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
 * Resolves a user's highest effective container access level across a root-to-target
 * verified manifest path using `"referenced"` (historical) principal-policy
 * membership at the principal heads each manifest cites.
 *
 * Fails closed synchronously via {@link assertContainerPathIntegrity} (labeled
 * `"historical container authorization"`) before folding grants, with the same
 * check precedence as {@link resolveContainerPathUserAccessLevel}:
 * 1. Non-root start -> `missing_dependency` (`"historical container authorization path must start at a root"`).
 * 2. Per-entry cross-organization -> `object_mismatch` (`"historical container authorization path crosses organizations"`).
 * 3. Per-entry duplicate/cycle/non-contiguous parent -> `missing_dependency` (`"historical container authorization path is not contiguous"`).
 *
 * Returns `null` for an empty path or when no historical grant reaches `userId`.
 * Accepts honest F1 ancestor advancement. Contrast with
 * {@link resolveContainerStatePathUserAccessLevel}, which folds already-trusted
 * states without validating path topology.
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

/**
 * Fail-closed authorization guard requiring a non-empty, topologically sound
 * verified manifest path that grants `input.userId` at least
 * `input.minimumAccessLevel` (evaluated at `input.membershipAt`, defaulting to
 * `"current"`).
 *
 * Throws {@link KeyingVerificationError} synchronously in exact precedence order:
 * 1. Missing or empty path -> `KeyingVerificationError("missing_dependency",
 *    "${input.label} path is required")`.
 * 2. Path topology via {@link assertContainerPathIntegrity} (`input.label`):
 *    - non-root start -> `missing_dependency` (`"${input.label} path must start at a root"`),
 *    - per-entry cross-organization -> `object_mismatch` (`"${input.label} path crosses organizations"`),
 *    - per-entry duplicate/cycle/non-contiguous parent -> `missing_dependency` (`"${input.label} path is not contiguous"`).
 * 3. Insufficient effective access (`null` or rank below `minimumAccessLevel`) ->
 *    `KeyingVerificationError("unauthorized", "${input.label} signer lacks ${input.minimumAccessLevel} access")`.
 *
 * Contrast with {@link resolveContainerStatePathUserAccessLevel}, which performs
 * a pure grant fold over already-trusted states without requiring a path,
 * checking topology, or throwing on insufficient access.
 *
 * @throws {KeyingVerificationError} Synchronous fail-closed refusal (`missing_dependency`,
 *   `object_mismatch`, or `unauthorized`).
 */
export function requireContainerPathUserAccess(input: {
  readonly membershipAt?: "current" | "referenced";
  readonly label: string;
  readonly minimumAccessLevel: ContainerAccessLevel;
  readonly path: readonly VerifiedContainerAccessManifest[] | undefined;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly userId: string;
}): void {
  const path = input.path;
  if (!path || path.length === 0) {
    throwVerification("missing_dependency", `${input.label} path is required`);
  }

  assertContainerPathIntegrity(path, input.label);
  const accessLevel = resolveContainerPathUserAccessLevelAt({
    membershipAt: input.membershipAt ?? "current",
    path,
    principalPolicies: input.principalPolicies,
    userId: input.userId,
  });

  if (
    accessLevel === null ||
    containerAccessLevelRank(accessLevel) <
      containerAccessLevelRank(input.minimumAccessLevel)
  ) {
    throwVerification(
      "unauthorized",
      `${input.label} signer lacks ${input.minimumAccessLevel} access`,
    );
  }
}

/**
 * Calculates current access from already-trusted states. This does not verify
 * signatures, brand manifests, validate path topology, or advance checkpoints.
 * Locally acknowledged plans and verified projections can both supply those
 * immutable states.
 *
 * Contrast with {@link resolveContainerPathUserAccessLevel},
 * {@link resolveHistoricalContainerPathUserAccessLevel}, and
 * {@link requireContainerPathUserAccess}: this helper intentionally skips
 * {@link assertContainerPathIntegrity} and does not throw
 * {@link KeyingVerificationError} for non-root, cross-organization, cyclic, or
 * non-contiguous state arrays. Callers handling untrusted or externally supplied
 * manifest paths must use the fail-closed manifest-path resolvers instead.
 */
export function resolveContainerStatePathUserAccessLevel(input: {
  readonly states: readonly ContainerAccessManifestState[];
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly userId: string;
}): ContainerAccessLevel | null {
  return resolveContainerPathUserAccessLevelAt({
    membershipAt: "current",
    path: input.states.map((state) => ({ state })),
    principalPolicies: input.principalPolicies,
    userId: input.userId,
  });
}
