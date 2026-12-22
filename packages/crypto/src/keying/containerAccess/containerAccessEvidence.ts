import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { VerifiedAccessEvent } from "../access/accessEventTypes";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import {
  principalPolicyDirectoryEvidence,
  resolveReferencedPrincipalMembersInCore,
} from "../principalPolicy/principalPolicyCrossingLookup";
import type {
  PrincipalPolicyAuthorization,
  ReferencedPrincipalHead,
} from "../principalPolicy/principalPolicyTypes";
import type {
  VerifiedContainerAccessManifest,
  VerifyContainerParentEdgeInput,
} from "./containerAccessTypes";

/*
 * What `@tearleads/core` reads of the verified values a container access
 * verifier is handed. Nothing here judges an artifact. Principal policy
 * reference matching and membership evaluation run in `@tearleads/core`,
 * either inline via stripped `principalPolicies` evidence or via streamed
 * `ResolvePrincipalPolicyReferences` + `CheckPrincipalPolicyMember` RPCs
 * when a policy directory exceeds one verification request's bound.
 */

/** Whose membership a path's group grants are read for, and as of when. */
export interface ContainerMembershipQuestion {
  readonly membershipAt: "current" | "referenced";
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly userId: unknown;
}

type PathEntry = Pick<VerifiedContainerAccessManifest, "state"> & {
  readonly manifestHash?: string;
};

/** One container of a path's evidence. */
export interface ContainerPathEvidenceEntry {
  readonly manifestHash?: unknown;
  /** The fields of the container's state the core reads. */
  readonly state: Readonly<Record<string, unknown>>;
  /**
   * Cited principal heads (raw `ReferencedPrincipalHead` records when
   * `principalPolicies` crosses inline, or `[principalType, principalId, member]`
   * tuples resolved via streamed core RPCs when the policy directory is oversized).
   */
  readonly principals?: readonly unknown[];
  /**
   * What the core answered the container's grants allow the user, where that
   * crosses in place of the grants and principals.
   */
  readonly level?: unknown;
}

/**
 * Resolves membership for every principal head cited in `path` via streamed
 * core RPCs (`ResolvePrincipalPolicyReferences` + `CheckPrincipalPolicyMember`).
 */
export function resolveContainerPathEntryMembers(
  path: readonly ContainerPathEvidenceEntry[],
  question: ContainerMembershipQuestion,
): ContainerPathEvidenceEntry[] {
  const heads: unknown[] = [];
  const headIndices: number[][] = [];
  for (const entry of path) {
    const indices: number[] = [];
    if (Array.isArray(entry.principals)) {
      for (const principal of entry.principals) {
        if (isPlainObject(principal)) {
          indices.push(heads.length);
          heads.push(principal);
        }
      }
    }
    headIndices.push(indices);
  }
  if (heads.length === 0) return [...path];
  const members = resolveReferencedPrincipalMembersInCore(heads, question);
  return path.map((entry, entryIndex) => {
    const indices = headIndices[entryIndex] ?? [];
    if (indices.length === 0 || !Array.isArray(entry.principals)) return entry;
    let cursor = 0;
    return {
      ...entry,
      principals: entry.principals.map((principal) => {
        if (!isPlainObject(principal)) return principal;
        const headIndex = indices[cursor++];
        const isMember =
          headIndex === undefined ? false : (members[headIndex] ?? false);
        const { principalType, principalId } = principal;
        return [principalType, principalId, isMember];
      }),
    };
  });
}

/**
 * A container path as the core reads it: of each container, where it sits,
 * its direct grants, and the principal heads it cites.
 */
export function containerPathEvidence(
  path: readonly PathEntry[] | undefined,
): ContainerPathEvidenceEntry[] | undefined {
  return path?.map(({ manifestHash, state }) => ({
    manifestHash,
    state: {
      containerId: state.containerId,
      organizationId: state.organizationId,
      parentContainerId: state.parentContainerId,
      parentManifestHash: state.parentManifestHash,
      systemSlot: state.systemSlot,
      directGrants: state.directGrants,
    },
    principals: state.referencedPrincipalHeads,
  }));
}

/** What the core reads of a container to hold the edge to its parent. */
export function containerParentEdgeChild({
  child,
}: VerifyContainerParentEdgeInput): Readonly<Record<string, unknown>> {
  return {
    containerId: child.state.containerId,
    manifestHash: child.manifestHash,
    parentContainerId: child.state.parentContainerId,
    parentManifestHash: child.state.parentManifestHash,
  };
}

/** A parent's verified manifests, each as its container and its hash. */
export function containerParentHistoryEvidence({
  parentHistory,
}: VerifyContainerParentEdgeInput): (readonly unknown[])[] {
  return parentHistory.map((parent) => [
    parent.state.containerId,
    parent.manifestHash,
  ]);
}

/**
 * A container and the history of its parent's manifests, as the core reads
 * them to hold the edge between the two.
 */
export function containerParentEdgeEvidence(
  input: VerifyContainerParentEdgeInput,
): unknown {
  return {
    child: containerParentEdgeChild(input),
    parentHistory: containerParentHistoryEvidence(input),
  };
}

function isPrincipalReference(
  value: unknown,
): value is ReferencedPrincipalHead {
  if (!isPlainObject(value)) return false;
  const {
    keyEpoch,
    keyFingerprint,
    principalId,
    principalType,
    stateHash,
    version,
  } = value;
  return (
    (principalType === "group" || principalType === "organization") &&
    typeof principalId === "string" &&
    typeof version === "number" &&
    typeof keyEpoch === "number" &&
    typeof stateHash === "string" &&
    typeof keyFingerprint === "string"
  );
}

/**
 * Resolves the `container.create` body's cited principal memberships via
 * streamed core RPCs when `principalPolicies` cannot cross inline.
 */
export function resolveBodyMemberPrincipalsInCore(
  body: unknown,
  question: ContainerMembershipQuestion,
): { principalType: string; principalId: string }[] {
  if (!isPlainObject(body)) return [];
  const { eventType, referencedPrincipalHeads: heads } = body;
  if (eventType !== "container.create" || !Array.isArray(heads)) return [];
  const validHeads = heads.filter(isPrincipalReference);
  if (validHeads.length === 0) return [];
  const members = resolveReferencedPrincipalMembersInCore(validHeads, question);
  return validHeads
    .filter((_, index) => members[index] === true)
    .map(({ principalType, principalId }) => ({ principalType, principalId }));
}

/** What `verifyContainerAccessManifest` hands the core, before it is encoded. */
export interface ContainerAccessManifestEvidence {
  readonly body: unknown;
  readonly event: unknown;
  readonly previousManifest: unknown;
  readonly previousContainerPath: ContainerPathEvidenceEntry[] | undefined;
  readonly parentContainerPath: ContainerPathEvidenceEntry[] | undefined;
  readonly destinationParentContainerPath:
    | ContainerPathEvidenceEntry[]
    | undefined;
  readonly principalPolicies: Readonly<Record<string, unknown>> | undefined;
}

/** A verified event as the core reads it: its hash and what it says. */
export function eventEvidence(event: VerifiedAccessEvent) {
  const signed = event?.event;
  return {
    eventHash: event?.eventHash,
    event: {
      objectKind: signed?.objectKind,
      eventType: signed?.eventType,
      objectId: signed?.objectId,
      organizationId: signed?.organizationId,
      previousManifestHash: signed?.previousManifestHash,
      signerUserId: signed?.signerUserId,
      dependencyManifestHashes: signed?.dependencyManifestHashes,
    },
  };
}

/**
 * The verified values `verifyContainerAccessManifest` is handed, as the core
 * reads them.
 */
export function containerAccessManifestEvidence({
  authorizationMembership = "current",
  destinationParentContainerPath,
  event,
  parentContainerPath,
  previousContainerPath,
  previousManifest = null,
  principalPolicies = [],
}: VerifyContainerAccessManifestInput): ContainerAccessManifestEvidence {
  return {
    body: event.body,
    event: eventEvidence(event),
    previousManifest: previousManifest
      ? {
          manifestHash: previousManifest.manifestHash,
          state: previousManifest.state,
        }
      : previousManifest,
    previousContainerPath: containerPathEvidence(previousContainerPath),
    parentContainerPath: containerPathEvidence(parentContainerPath),
    destinationParentContainerPath: containerPathEvidence(
      destinationParentContainerPath,
    ),
    principalPolicies: principalPolicyDirectoryEvidence(
      principalPolicies,
      authorizationMembership,
    ),
  };
}
