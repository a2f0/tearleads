import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { AccessManifest } from "../access/accessManifestTypes";
import {
  crossingLength,
  encodeIfItFits,
  listArtifactBound,
} from "../access/accessWire";
import {
  type ContainerMembershipQuestion,
  type ContainerPathEvidenceEntry,
  containerPathEvidence,
} from "../containerAccess/containerAccessEvidence";
import {
  answerContainerPathGrants,
  resolveContainerPathAccessInCore,
} from "../containerAccess/containerPathCrossing";
import {
  type ArtifactJson,
  encodeArtifactJson,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import { isKeyingCanonicalJson } from "../core/canonicalJsonGuard";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { throwCoreRefusal } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { throwVerification } from "../core/shared";
import { KeyingVerificationError } from "../core/verificationError";
import type {
  AttachmentAccessEventBody,
  AttachmentBindAccessEventBody,
  AttachmentDetachAccessEventBody,
} from "./attachmentAccessTypes";
import {
  type AuthorizingPathsEvidence,
  chainsOf,
  type PathWriter,
  WHOLE_PATHS,
} from "./documentAccessEvidence";
import type {
  DocumentAccessEventBody,
  DocumentBlobRewrap,
  DocumentLinkSetManifestState,
} from "./documentAccessTypes";
import type { DocumentPurgeAccessEventBody } from "./documentPurgeTypes";

/*
 * How the document access verifiers' arguments cross into `@tearleads/core`,
 * and how what it answers becomes the values this package returns. Nothing
 * here judges an artifact: an untrusted value crosses as it is, and an answer
 * is read as what the core normalized.
 */

type Client = typeof documentKeyingClient;
/** A derived link set as it crosses: `DocumentLinkSetDerived`. */
export type DerivedLinkSet = Extract<
  ReturnType<Client["deriveDocumentLinkSetManifest"]>["outcome"],
  { case: "value" }
>["value"];

/**
 * An event body holds lists no `@tearleads/validators` limit caps: its bound
 * is the longest any keying request carries.
 */
export const BODY_BOUND = listArtifactBound("document access event body");
export const STATE_BOUND = listArtifactBound(
  "document link-set manifest state",
);

/**
 * The most JSON text one verification hands the core: three artifacts at
 * their bound. An event may cite 6,400 manifests, which is most of one
 * artifact, and the paths that authorize it then cross as two more: their
 * containers, and their manifests' hashes.
 */
const MAX_VERIFICATION_JSON_LENGTH = 3 * MAX_KEYING_ARTIFACT_JSON_LENGTH;

/** Whether artifacts are together no longer than one verification carries. */
export function fitInOneVerification(
  artifacts: readonly (ArtifactJson | undefined)[],
): boolean {
  let length = 0;
  for (const artifact of artifacts) {
    if (artifact) length += crossingLength(artifact);
  }
  return length <= MAX_VERIFICATION_JSON_LENGTH;
}

type Path = NonNullable<Parameters<PathWriter["path"]>[0]>;

/**
 * A path as its containers and what the core answers each one's grants allow
 * the user, in place of the grants: how a path too long to cross with a
 * verification crosses.
 */
function answeredPathEvidence(
  path: Path | undefined,
  question: ContainerMembershipQuestion,
): ContainerPathEvidenceEntry[] | undefined {
  const evidence = containerPathEvidence(path);
  return evidence && answerContainerPathGrants(evidence, question);
}

/**
 * A chain as the core answers for it: its organization, its containers, and
 * what the grants of each allow the user, or the refusal of a chain that
 * does not start at a root, stay in one organization, and run from parent to
 * child. The refusal crosses with the chain, for the verifier to give where
 * it holds its paths sound: after everything it checks before them, and
 * after its event's signature.
 */
function answeredChain(
  chain: Path,
  question: ContainerMembershipQuestion,
  label: string,
): unknown {
  const answered = answeredPathEvidence(chain, question) ?? [];
  const summary = {
    organizationId: chain[0]?.state.organizationId,
    ids: chain.map(({ state }) => state.containerId),
    levels: answered.map(({ level }) => level ?? null),
  };
  try {
    resolveContainerPathAccessInCore({
      path: answered,
      userId: question.userId,
      label,
    });
    return summary;
  } catch (error) {
    if (!(error instanceof KeyingVerificationError)) throw error;
    return {
      ...summary,
      refused: [error.code, error.message.toWellFormed()],
    };
  }
}

/**
 * Paths the core answers for chain by chain, before the verification. They
 * then cross as each chain's organization, containers, and answers, with
 * the hashes of its manifests apart from them. This is how the paths of a
 * document in many deep containers cross: thousands of manifests, each an
 * id, a level, and a hash.
 */
const ANSWERED_PATHS: PathWriter = {
  path: answeredPathEvidence,
  paths: (paths, question, label) => {
    const { chains, views } = chainsOf(paths);
    return {
      chains: chains.map((chain) => answeredChain(chain, question, label)),
      authorizingContainerPaths: views,
      pathHashes: chains.map((chain) =>
        chain.map(({ manifestHash }) => manifestHash),
      ),
    };
  },
};

/**
 * The evidence of a verification as it crosses beside `beside`, each value
 * `write` returns as an artifact of its own, and none for a value that is
 * `undefined`: whole if they fit together, and otherwise with paths as the
 * core answered for them, so that no container's grants are part of the
 * request. Evidence that still does not fit is refused: no verification
 * within the limits of a document is that long.
 */
export function crossEvidence(
  write: (paths: PathWriter) => readonly unknown[],
  beside: readonly ArtifactJson[],
): (ArtifactJson | undefined)[] {
  for (const paths of [WHOLE_PATHS, ANSWERED_PATHS]) {
    const artifacts = write(paths).map((value) =>
      value === undefined ? undefined : encodeIfItFits(value),
    );
    if (
      !artifacts.includes(null) &&
      fitInOneVerification([
        ...beside,
        ...artifacts.map((artifact) => artifact ?? undefined),
      ])
    ) {
      return artifacts.map((artifact) => artifact ?? undefined);
    }
  }
  return throwVerification(
    "invalid_shape",
    "document access verification is larger than a keying request carries",
  );
}

/**
 * The paths that authorize an event as the two values they cross as: the
 * chains and each path's place on them, and the hashes of the chains'
 * manifests where those cross apart.
 */
export function pathArtifacts({
  containers,
  chains,
  authorizingContainerPaths,
  pathHashes,
  principalPolicies,
}: AuthorizingPathsEvidence): [unknown, unknown] {
  return [
    {
      containers,
      chains,
      authorizingContainerPaths,
      ...(principalPolicies === undefined ? {} : { principalPolicies }),
    },
    pathHashes,
  ];
}

function fault(): never {
  throw new Error("@tearleads/core answered with a value of the wrong type");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : fault();
}

function count(value: unknown): number {
  return typeof value === "number" ? value : fault();
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : fault();
}

/** The object the core's canonical JSON `json` holds. */
function parsed(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  return isPlainObject(value) ? value : fault();
}

function record(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : fault();
}

/** A value of canonical JSON the core normalized and wrote. */
function canonical(value: unknown): KeyingCanonicalJson {
  return isKeyingCanonicalJson(value) ? value : fault();
}

/** A link-set state the core normalized. */
export function linkSetStateFromJson(
  json: string,
): DocumentLinkSetManifestState {
  const {
    documentId,
    organizationId,
    epoch,
    previousManifestHash,
    eventHash,
    linkedContainerIds,
  } = parsed(json);
  return {
    version: 1,
    documentId: text(documentId),
    organizationId: text(organizationId),
    epoch: count(epoch),
    previousManifestHash: nullableText(previousManifestHash),
    eventHash: text(eventHash),
    linkedContainerIds: list(linkedContainerIds).map(text),
  };
}

/** The access manifest of a link-set state the core derived. */
export function manifestFromDerived(
  derived: DerivedLinkSet,
  state: DocumentLinkSetManifestState = linkSetStateFromJson(derived.state),
): AccessManifest {
  return {
    version: 1,
    objectKind: "document",
    objectId: state.documentId,
    organizationId: state.organizationId,
    epoch: state.epoch,
    previousManifestHash: state.previousManifestHash,
    eventHash: state.eventHash,
    structuralHash: derived.structuralHash,
    grantRoot: derived.grantRoot,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
    keyTargetHash: derived.keyTargetHash,
  };
}

/** What `DeriveDocumentLinkSetManifest` answers, or its refusal thrown. */
export function deriveLinkSet(
  source: NonNullable<
    NonNullable<
      Parameters<Client["deriveDocumentLinkSetManifest"]>[0]
    >["source"]
  >,
): DerivedLinkSet {
  const { outcome } = documentKeyingClient.deriveDocumentLinkSetManifest({
    source,
  });
  return outcome.case === "value"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/** The canonical JSON of the body of `kind` the core normalized. */
function normalizedBody(
  kind: "linkSet" | "attachment" | "purge",
  body: unknown,
): string {
  const { outcome } = documentKeyingClient.normalizeDocumentAccessBody({
    body: { case: kind, value: encodeArtifactJson(body, BODY_BOUND) },
  });
  return outcome.case === "json"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

function targetFromValue(
  value: unknown,
): DocumentBlobRewrap["targets"][number] {
  const {
    bindingId,
    documentId,
    containerId,
    containerManifestHash,
    containerKeyEpochId,
    containerKeyEpoch,
    wrappedKey,
    wrappingMetadata,
  } = record(value);
  return {
    bindingId: text(bindingId),
    documentId: text(documentId),
    containerId: text(containerId),
    containerManifestHash: text(containerManifestHash),
    containerKeyEpochId: text(containerKeyEpochId),
    containerKeyEpoch: count(containerKeyEpoch),
    wrappedKey: text(wrappedKey),
    wrappingMetadata: canonical(wrappingMetadata),
  };
}

function rewrapFromValue(value: unknown): DocumentBlobRewrap {
  const { blobId, contentKeyEpoch, targets } = record(value);
  return {
    blobId: text(blobId),
    contentKeyEpoch: count(contentKeyEpoch),
    targets: list(targets).map(targetFromValue),
  };
}

/** A `document.link` or `document.unlink` body the core normalized. */
export function linkSetBody(body: unknown): DocumentAccessEventBody {
  const { eventType, blobRewraps, containerId, containerManifestHash } = parsed(
    normalizedBody("linkSet", body),
  );
  if (eventType !== "document.link" && eventType !== "document.unlink") {
    return fault();
  }
  return {
    eventType,
    blobRewraps: list(blobRewraps).map(rewrapFromValue),
    containerId: text(containerId),
    containerManifestHash: text(containerManifestHash),
  };
}

/** An attachment body, read from the core's canonical JSON of it. */
export function attachmentBodyFromJson(
  json: string,
): AttachmentAccessEventBody {
  const {
    eventType,
    bindingId,
    blobId,
    documentId,
    slotId,
    expectedBindingId,
    documentManifestHash: manifestHash,
  } = parsed(json);
  const fields = {
    bindingId: text(bindingId),
    blobId: text(blobId),
    documentId: text(documentId),
    slotId: text(slotId),
  };
  const documentManifestHash = text(manifestHash);
  if (eventType === "attachment.bind") {
    const bind: AttachmentBindAccessEventBody = {
      eventType,
      ...fields,
      expectedBindingId: nullableText(expectedBindingId),
      documentManifestHash,
    };
    return bind;
  }
  if (eventType !== "attachment.detach") return fault();
  const detach: AttachmentDetachAccessEventBody = {
    eventType,
    ...fields,
    documentManifestHash,
  };
  return detach;
}

/** An `attachment.bind` or `attachment.detach` body the core normalized. */
export function attachmentBody(body: unknown): AttachmentAccessEventBody {
  return attachmentBodyFromJson(normalizedBody("attachment", body));
}

/** A `document.purge` body the core normalized. */
export function purgeBody(body: unknown): DocumentPurgeAccessEventBody {
  const {
    authorizingContainerManifestHashes,
    containerId,
    containerManifestHash,
    documentManifestHash,
  } = parsed(normalizedBody("purge", body));
  return {
    authorizingContainerManifestHashes: list(
      authorizingContainerManifestHashes,
    ).map(text),
    containerId: text(containerId),
    containerManifestHash: text(containerManifestHash),
    documentManifestHash: text(documentManifestHash),
    eventType: "document.purge",
  };
}
