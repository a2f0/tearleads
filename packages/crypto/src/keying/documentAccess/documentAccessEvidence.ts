import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import {
  type ContainerMembershipQuestion,
  type ContainerPathEvidenceEntry,
  containerPathEvidence,
} from "../containerAccess/containerAccessEvidence";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type { PrincipalPolicyAuthorization } from "../principalPolicy/principalPolicyTypes";
import type {
  VerifyAttachmentBindingEventInput,
  VerifyAttachmentDetachEventInput,
} from "./attachmentAccessTypes";
import type { DocumentLinkSetManifestState } from "./documentAccessTypes";
import type { VerifyDocumentPurgeEventInput } from "./documentPurgeTypes";

/*
 * What `@tearleads/core` reads of the verified values a document access
 * verifier is handed. Nothing here judges an artifact. A value another
 * verifier accepted crosses as the fields the TypeScript read of it, and a
 * container path as `containerPathEvidence` writes one: its containers, and
 * for each principal a container cites whether the user is a member of it,
 * which the principal policies answer and the core does not hold yet.
 */

type Path = readonly VerifiedContainerAccessManifest[];
type Paths = readonly Path[];

/** A verified event as the core reads it: its hash and what it says. */
function eventEvidence(event: VerifyDocumentLinkSetManifestInput["event"]) {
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

/** A verified link set as the core reads it: its hash and where it links. */
export function linkSetEvidence(
  manifest:
    | {
        readonly manifestHash?: unknown;
        readonly state?: Partial<DocumentLinkSetManifestState>;
      }
    | null
    | undefined,
): unknown {
  if (!manifest) return manifest;
  const { documentId, organizationId, epoch, linkedContainerIds } =
    manifest.state ?? {};
  return {
    manifestHash: manifest.manifestHash,
    state: { documentId, organizationId, epoch, linkedContainerIds },
  };
}

/** The paths that authorize an event, as the core reads several of them. */
export interface AuthorizingPathsEvidence {
  /** What the paths hold, each once. */
  readonly containers: unknown[];
  /** Each path, by the places of what it holds in `containers`. */
  readonly authorizingContainerPaths: unknown[] | undefined;
}

/** How the evidence of container paths is written. */
export interface PathWriter {
  /** One path: `containerPathEvidence`. */
  readonly path: typeof containerPathEvidence;
  /** The paths that authorize the event `label` names. */
  readonly paths: (
    paths: Paths | undefined,
    question: ContainerMembershipQuestion,
    label: string,
  ) => AuthorizingPathsEvidence;
}

/**
 * Paths as the core reads several of them: each container once, in
 * `containers`, and each path as the places of its containers there. The
 * paths that authorize one event share their ancestors, so a path for every
 * cited ancestor of a deep container names each of them many times.
 * `contained` says what `containers` holds of the manifests.
 */
export function placedPaths<Contained>(
  paths: Paths | undefined,
  contained: (manifests: VerifiedContainerAccessManifest[]) => Contained[],
): {
  containers: Contained[];
  authorizingContainerPaths: number[][] | undefined;
} {
  const places = new Map<VerifiedContainerAccessManifest, number>();
  const manifests: VerifiedContainerAccessManifest[] = [];
  const placed = paths?.map((path) =>
    path.map((manifest) => {
      const known = places.get(manifest);
      if (known !== undefined) return known;
      places.set(manifest, manifests.length);
      return manifests.push(manifest) - 1;
    }),
  );
  return {
    containers: contained(manifests),
    authorizingContainerPaths: placed,
  };
}

/** Paths that cross whole: every container with its grants. */
export const WHOLE_PATHS: PathWriter = {
  path: containerPathEvidence,
  paths: (paths, question) =>
    placedPaths(
      paths,
      (manifests) => containerPathEvidence(manifests, question) ?? [],
    ),
};

/** The event a link-set body says it is of, to name its paths by. */
function linkSetLabel(body: unknown): string {
  if (!isPlainObject(body)) return "document access";
  const { eventType } = body;
  return typeof eventType === "string" ? eventType : "document access";
}

/** Whether any linked container's membership is read as of the cited state. */
function linkedMembership(
  authorizationMembership: unknown,
): "current" | "referenced" {
  return authorizationMembership === "referenced" ? "referenced" : "current";
}

/** What `verifyDocumentLinkSetManifest` hands the core, before it is encoded. */
export interface DocumentLinkSetManifestEvidence {
  readonly body: unknown;
  readonly evidence: {
    readonly event: unknown;
    readonly previousManifest: unknown;
    readonly historical: boolean;
    readonly targetContainerPath: ContainerPathEvidenceEntry[] | undefined;
    /** The containers of the authorizing paths, each once. */
    readonly containers: unknown[];
    /** Each authorizing path, by the places of its containers. */
    readonly authorizingContainerPaths: unknown[] | undefined;
  };
}

/**
 * The verified values `verifyDocumentLinkSetManifest` is handed, as the core
 * reads them. `historical` says the linked containers' paths are read as of
 * the states they cite.
 */
export function documentLinkSetManifestEvidence(
  {
    authorizationMembership = "current",
    authorizingContainerPaths,
    event,
    previousManifest = null,
    principalPolicies = [],
    targetContainerPath,
  }: VerifyDocumentLinkSetManifestInput,
  write: PathWriter = WHOLE_PATHS,
): DocumentLinkSetManifestEvidence {
  const userId = event?.event?.signerUserId;
  const linked = linkedMembership(authorizationMembership);
  return {
    body: event?.body,
    evidence: {
      event: eventEvidence(event),
      previousManifest: linkSetEvidence(previousManifest),
      historical: linked === "referenced",
      targetContainerPath: write.path(targetContainerPath, {
        membershipAt: authorizationMembership,
        principalPolicies,
        userId,
      }),
      ...write.paths(
        authorizingContainerPaths,
        { membershipAt: linked, principalPolicies, userId },
        linkSetLabel(event?.body),
      ),
    },
  };
}

/** The user an event that is not verified yet says signed it. */
function claimedSignerUserId(event: unknown): string {
  if (!isPlainObject(event)) return "";
  const { signerUserId } = event;
  return typeof signerUserId === "string" ? signerUserId : "";
}

type AttachmentInput = VerifyAttachmentBindingEventInput &
  VerifyAttachmentDetachEventInput;

/**
 * The verified values an attachment verifier is handed, and what it holds the
 * event to, as the core reads them. `kind` is the event the verifier is for;
 * only `attachment.bind` holds its event to a previous binding.
 */
export function attachmentEventEvidence(
  kind: "attachment.bind" | "attachment.detach",
  {
    authorizationMembership = "current",
    authorizingContainerPaths,
    documentManifest,
    event,
    expectedBindingId,
    expectedBlobId,
    expectedDocumentId,
    expectedDocumentManifestHash,
    expectedPreviousBindingId,
    principalPolicies = [],
  }: AttachmentInput,
  write: PathWriter = WHOLE_PATHS,
): unknown {
  const linked = linkedMembership(authorizationMembership);
  return {
    kind,
    historical: linked === "referenced",
    documentManifest: linkSetEvidence(documentManifest),
    ...write.paths(
      authorizingContainerPaths,
      {
        membershipAt: linked,
        principalPolicies,
        // The paths are read only once the event verified, and then for the
        // user it names.
        userId: claimedSignerUserId(event),
      },
      kind,
    ),
    expected: {
      bindingId: expectedBindingId,
      blobId: expectedBlobId,
      documentId: expectedDocumentId,
      documentManifestHash: expectedDocumentManifestHash,
      ...(kind === "attachment.bind" && {
        previousBindingId: expectedPreviousBindingId,
      }),
    },
  };
}

/** What `verifyDocumentPurgeEvent` hands the core, before it is encoded. */
export function documentPurgeEvidence(
  {
    authorizingContainerPath,
    documentManifest,
    event,
    expectedDocumentId,
    principalPolicies,
  }: VerifyDocumentPurgeEventInput,
  write: PathWriter = WHOLE_PATHS,
): { body: unknown; evidence: unknown } {
  const policies: readonly PrincipalPolicyAuthorization[] =
    principalPolicies ?? [];
  return {
    body: event?.body,
    evidence: {
      event: eventEvidence(event),
      documentManifest: linkSetEvidence(documentManifest),
      authorizingContainerPath: write.path(authorizingContainerPath, {
        membershipAt: "referenced",
        principalPolicies: policies,
        userId: event?.event?.signerUserId,
      }),
      expectedDocumentId,
    },
  };
}
