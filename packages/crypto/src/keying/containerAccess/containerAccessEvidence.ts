import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { deriveOrganizationMetadataContainerSystemSlot } from "../../organization/organizationSystemSlot";
import type { VerifyContainerAccessManifestInput } from "../access/accessManifestVerificationTypes";
import { principalPolicyEntryForReference } from "../principalPolicy/principalPolicyReference";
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
 * verifier is handed. Nothing here judges an artifact. A value another
 * verifier accepted crosses as the fields the TypeScript read of it, and
 * what a verifier that is not in the core yet answers about one crosses
 * beside it:
 *
 * - whether a user is a member of the principal a container cites, which
 *   `principalPolicyEntryForReference` of `keying/principalPolicy` decides;
 * - an organization's metadata slot, which `organization/` derives.
 */

/** Whose membership a path's group grants are read for, and as of when. */
export interface ContainerMembershipQuestion {
  readonly membershipAt: "current" | "referenced";
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly userId: string;
}

/**
 * Whether the user is a member of the principal `reference` cites: the first
 * policy that holds the cited state decides, by its current projection or by
 * the projection of the cited state.
 */
export function isReferencedPrincipalMember(
  { membershipAt, principalPolicies, userId }: ContainerMembershipQuestion,
  reference: ReferencedPrincipalHead,
): boolean {
  const policy = principalPolicies.find(
    (candidate) =>
      principalPolicyEntryForReference({ policy: candidate, reference }) !==
      undefined,
  );
  if (!policy) return false;
  const projection =
    membershipAt === "current"
      ? policy.projection
      : principalPolicyEntryForReference({ policy, reference })?.projection;
  return projection?.some((member) => member.userId === userId) ?? false;
}

type PathEntry = Pick<VerifiedContainerAccessManifest, "state"> & {
  readonly manifestHash?: string;
};

/** One container of a path's evidence. */
export interface ContainerPathEvidenceEntry {
  readonly manifestHash?: unknown;
  /** The fields of the container's state the core reads. */
  readonly state: Readonly<Record<string, unknown>>;
  /** Each cited principal's type and id, and whether the user is a member. */
  readonly principals?: readonly unknown[];
  /**
   * What the core answered the container's grants allow the user, where that
   * crosses in place of the grants and principals.
   */
  readonly level?: unknown;
}

/**
 * A container path as the core reads it: of each container, where it sits,
 * its direct grants, and for each principal head it cites whether the user
 * is a member of that principal.
 */
export function containerPathEvidence(
  path: readonly PathEntry[] | undefined,
  question: ContainerMembershipQuestion,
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
    principals: state.referencedPrincipalHeads.map((head) => [
      head.principalType,
      head.principalId,
      isReferencedPrincipalMember(question, head),
    ]),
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
 * The principals a `container.create` body cites of which the user is a
 * member. A head the body's normalizer refuses is none of them.
 */
function bodyMemberPrincipals(
  body: unknown,
  question: ContainerMembershipQuestion,
): { principalType: string; principalId: string }[] {
  if (!isPlainObject(body)) return [];
  const { eventType, referencedPrincipalHeads: heads } = body;
  if (eventType !== "container.create" || !Array.isArray(heads)) return [];
  return heads
    .filter(isPrincipalReference)
    .filter((head) => isReferencedPrincipalMember(question, head))
    .map(({ principalType, principalId }) => ({ principalType, principalId }));
}

/** The metadata slot of the organization a system container is created in. */
async function organizationMetadataSlot(
  body: unknown,
  organizationId: string,
): Promise<string | undefined> {
  if (!isPlainObject(body)) return undefined;
  const { eventType, systemSlot } = body;
  return eventType === "container.create" && typeof systemSlot === "string"
    ? deriveOrganizationMetadataContainerSystemSlot({ organizationId })
    : undefined;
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
  readonly bodyMembers: { principalType: string; principalId: string }[];
  readonly organizationMetadataSlot: string | undefined;
}

/**
 * The verified values `verifyContainerAccessManifest` is handed, as the core
 * reads them.
 */
export async function containerAccessManifestEvidence({
  authorizationMembership = "current",
  destinationParentContainerPath,
  event,
  parentContainerPath,
  previousContainerPath,
  previousManifest = null,
  principalPolicies = [],
}: VerifyContainerAccessManifestInput): Promise<ContainerAccessManifestEvidence> {
  const question: ContainerMembershipQuestion = {
    membershipAt: authorizationMembership,
    principalPolicies,
    userId: event.event.signerUserId,
  };
  return {
    body: event.body,
    event: {
      eventHash: event.eventHash,
      event: {
        objectKind: event.event.objectKind,
        eventType: event.event.eventType,
        objectId: event.event.objectId,
        organizationId: event.event.organizationId,
        previousManifestHash: event.event.previousManifestHash,
        signerUserId: event.event.signerUserId,
        dependencyManifestHashes: event.event.dependencyManifestHashes,
      },
    },
    previousManifest: previousManifest
      ? {
          manifestHash: previousManifest.manifestHash,
          state: previousManifest.state,
        }
      : previousManifest,
    previousContainerPath: containerPathEvidence(
      previousContainerPath,
      question,
    ),
    parentContainerPath: containerPathEvidence(parentContainerPath, question),
    destinationParentContainerPath: containerPathEvidence(
      destinationParentContainerPath,
      question,
    ),
    bodyMembers: bodyMemberPrincipals(event.body, question),
    organizationMetadataSlot: await organizationMetadataSlot(
      event.body,
      event.event.organizationId,
    ),
  };
}
