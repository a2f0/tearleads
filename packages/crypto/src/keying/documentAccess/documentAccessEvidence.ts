import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { VerifyDocumentLinkSetManifestInput } from "../access/accessManifestVerificationTypes";
import {
  type ContainerMembershipQuestion,
  type ContainerPathEvidenceEntry,
  containerPathEvidence,
} from "../containerAccess/containerAccessEvidence";
import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import { principalPolicyDirectoryEvidence } from "../principalPolicy/principalPolicyCrossingLookup";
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
  /** The containers of the chains, each once, where the chains name them. */
  readonly containers?: unknown[] | undefined;
  /** The chains of containers the paths run along. */
  readonly chains: unknown[];
  /** For each path, its chain and its length, one after the other. */
  readonly authorizingContainerPaths: number[] | undefined;
  /** For each chain, the hashes of its manifests, where they cross apart. */
  readonly pathHashes?: unknown[][] | undefined;
  /** Stripped inline principal policy directory for whole-path evaluation. */
  readonly principalPolicies?: Readonly<Record<string, unknown>> | undefined;
}

/** How the evidence of container paths is written. */
export interface PathWriter {
  /** One path, whole or answered by the core. */
  readonly path: (
    path: Path | undefined,
    question: ContainerMembershipQuestion,
  ) => ContainerPathEvidenceEntry[] | undefined;
  /** The paths that authorize the event `label` names. */
  readonly paths: (
    paths: Paths | undefined,
    question: ContainerMembershipQuestion,
    label: string,
  ) => AuthorizingPathsEvidence;
}

type Manifest = VerifiedContainerAccessManifest;

/** A container on the way down some path, and the paths that go on from it. */
interface Step {
  readonly manifest: Manifest;
  readonly parent: Step | undefined;
  readonly depth: number;
  readonly next: Map<Manifest, Step>;
  chain?: number;
}

/**
 * The chains paths run along. A historical reader hands over a path for
 * every manifest an event cites, each the first containers of a longer one:
 * the paths of a document in a container a hundred deep hold five thousand
 * manifests between them, and a hundred different ones. So paths cross as
 * the longest of them, the chains, and for each path its chain and its
 * length, one after the other in `views`. Nothing here reads a manifest:
 * two paths share a chain where they hold the same manifests, by identity.
 */
export function chainsOf(paths: Paths | undefined): {
  chains: Manifest[][];
  views: number[] | undefined;
} {
  const chains: Manifest[][] = [];
  if (!paths) return { chains, views: undefined };
  const roots = new Map<Manifest, Step>();
  const ends = paths.map((path) => {
    let step: Step | undefined;
    for (const manifest of path) {
      const next: Map<Manifest, Step> = step ? step.next : roots;
      const known = next.get(manifest);
      const parent: Step | undefined = step;
      step = known ?? {
        manifest,
        parent,
        depth: (parent?.depth ?? 0) + 1,
        next: new Map(),
      };
      next.set(manifest, step);
    }
    return step;
  });
  /** The chain through `step`: the one of a longest path that holds it. */
  const chainThrough = (step: Step): number => {
    if (step.chain !== undefined) return step.chain;
    let last = step;
    for (let [more] = last.next.values(); more; [more] = last.next.values()) {
      last = more;
    }
    const chain: Manifest[] = [];
    for (let at: Step | undefined = last; at; at = at.parent) {
      chain.push(at.manifest);
      at.chain ??= chains.length;
    }
    chains.push(chain.reverse());
    return step.chain ?? chains.length - 1;
  };
  return {
    chains,
    views: ends.flatMap((end) =>
      end ? [chainThrough(end), end.depth] : [0, 0],
    ),
  };
}

/** Paths that cross whole: every container with its grants and raw policy heads. */
export const WHOLE_PATHS: PathWriter = {
  path: (path) => containerPathEvidence(path),
  paths: (paths, question) => {
    const { chains, views } = chainsOf(paths);
    const places = new Map<Manifest, number>();
    const manifests: Manifest[] = [];
    const placed = chains.map((chain) =>
      chain.map((manifest) => {
        const known = places.get(manifest);
        if (known !== undefined) return known;
        places.set(manifest, manifests.length);
        return manifests.push(manifest) - 1;
      }),
    );
    const principalPolicies = principalPolicyDirectoryEvidence(
      question.principalPolicies,
      question.membershipAt,
    );
    return {
      containers: containerPathEvidence(manifests) ?? [],
      chains: placed,
      authorizingContainerPaths: views,
      ...(principalPolicies === undefined ? {} : { principalPolicies }),
    };
  },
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
  } & AuthorizingPathsEvidence;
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
): AuthorizingPathsEvidence & Record<string, unknown> {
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
  const inlinePolicies =
    write === WHOLE_PATHS
      ? principalPolicyDirectoryEvidence(policies, "referenced")
      : undefined;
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
      ...(inlinePolicies === undefined
        ? {}
        : { principalPolicies: inlinePolicies }),
    },
  };
}
