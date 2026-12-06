import {
  type DocumentContentKeyTarget,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { isPlainObject as isPlainRecord } from "@tearleads/validators/isPlainObject";
import type {
  ContainerManifestRef,
  DocumentContentKeyTargetEnvelope,
} from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  ContainerKeyingPathResponse,
  DocumentWriterProjectionResponse,
  PublicContainerManifestPathResponse,
} from "@tearleads/validators/response";
import { ProjectionDependencyUnavailableError } from "../../../shared/dependencyUnavailable";
import {
  describeDocumentTargetKek,
  normalizeDocumentKekTargetResponse,
  readManifestContainerId,
  serializeCanonical,
  sortDocumentTargets,
  targetEnvelopeReference,
  targetKey,
  uniqueSortedStrings,
} from "../readers";
import type { DocumentLinkSetMutationOperation } from "../types";

/**
 * A verified content-key target together with its signed container wrapping
 * public key (`containerKeyPublicKey`), read exclusively from a verified
 * container manifest head (either `authorizingContainerPaths` or
 * `linkedContainerPublicPaths`).
 */
export interface VerifiedDocumentWrapTarget extends DocumentContentKeyTarget {
  readonly containerKeyPublicKey: string;
}

function readManifestContainerKeyPublicKey(
  bundle: AccessManifestBundleWireResponse,
): string | null {
  const publicKey = isPlainRecord(bundle.state)
    ? Reflect.get(bundle.state, "containerKeyPublicKey")
    : undefined;
  return typeof publicKey === "string" && publicKey.length > 0
    ? publicKey
    : null;
}

function readManifestContainerKeyEpochId(
  bundle: AccessManifestBundleWireResponse,
): string | null {
  const epochId = isPlainRecord(bundle.state)
    ? Reflect.get(bundle.state, "containerKeyEpochId")
    : undefined;
  return typeof epochId === "string" && epochId.length > 0 ? epochId : null;
}

export function deriveDocumentCreateTargets(
  projection: ContainerKeyingPathResponse,
): DocumentContentKeyTarget[] {
  const targetIndex = projection.path.length - 1;
  const targetManifest = projection.path[targetIndex];
  if (!targetManifest) {
    throw new Error("Container writer projection path is empty");
  }

  if (readManifestContainerId(targetManifest) !== projection.containerId) {
    throw new Error("Container writer projection target path is inconsistent");
  }

  const targetKek = projection.containerKeks[targetIndex];
  if (!targetKek) {
    throw new Error("Container writer projection target KEK is unavailable");
  }
  if (targetKek.containerId !== projection.containerId) {
    throw new Error("Container writer projection target KEK is inconsistent");
  }
  if (targetKek.accessManifestHash !== targetManifest.manifestHash) {
    throw new Error("Container writer projection target KEK is stale");
  }

  return [
    {
      containerId: targetKek.containerId,
      containerManifestHash: targetKek.accessManifestHash,
      containerKeyEpochId: targetKek.containerKeyEpochId,
      containerKeyEpoch: targetKek.containerKeyEpoch,
    },
  ];
}

export function mergeTargetEnvelopes(
  targets: readonly DocumentContentKeyTarget[],
  envelopes: readonly DocumentContentKeyTargetEnvelope[],
): DocumentContentKeyTargetEnvelope[] {
  const expectedByKey = new Map(
    targets.map((target) => [targetKey(target), target]),
  );
  const envelopeByKey = new Map<string, DocumentContentKeyTargetEnvelope>();

  for (const envelope of envelopes) {
    const key = targetKey(envelope);
    if (!expectedByKey.has(key)) {
      throw new Error("Document content-key target envelope is unexpected");
    }
    if (envelopeByKey.has(key)) {
      throw new Error("Document content-key target envelope is duplicated");
    }
    if (envelope.wrappedKey.length === 0) {
      throw new Error("Document content-key target envelope is empty");
    }
    if (!isPlainRecord(envelope.wrappingMetadata)) {
      throw new Error(
        "Document content-key target wrapping metadata must be an object",
      );
    }
    envelopeByKey.set(key, envelope);
  }

  return sortDocumentTargets(targets).map((target) => {
    const envelope = envelopeByKey.get(targetKey(target));
    if (!envelope) {
      throw new Error("Document content-key target envelope is missing");
    }
    return envelope;
  });
}

function projectionLeafContainerId(
  projection: ContainerKeyingPathResponse,
): string | null {
  const leafBundle = projection.path.at(-1);
  return leafBundle ? readManifestContainerId(leafBundle) : null;
}

export function describeProjectionTargetKek(
  projection: ContainerKeyingPathResponse,
): string {
  const targetKek = projection.containerKeks.at(-1);
  const containerId =
    projectionLeafContainerId(projection) ??
    targetKek?.containerId ??
    projection.containerId;
  return targetKek
    ? `container ${containerId} epoch ${targetKek.containerKeyEpochId}`
    : `container ${containerId}`;
}

export function deriveDocumentTargetFromProjection(
  projection: ContainerKeyingPathResponse,
): DocumentContentKeyTarget {
  const target = deriveDocumentCreateTargets(projection)[0];
  if (!target) {
    throw new Error("Document target projection is unavailable");
  }
  return target;
}

export function deriveDocumentTargetWithPublicKeyFromProjection(
  projection: ContainerKeyingPathResponse,
): VerifiedDocumentWrapTarget {
  const target = deriveDocumentTargetFromProjection(projection);
  const leaf = projection.path.at(-1);
  const containerKeyPublicKey = leaf
    ? readManifestContainerKeyPublicKey(leaf)
    : null;
  if (!containerKeyPublicKey) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Container writer projection leaf for ${target.containerId} is missing containerKeyPublicKey`,
    );
  }
  return { ...target, containerKeyPublicKey };
}

export function deriveDocumentTargetWithPublicKeyFromPublicPath(
  publicPath: PublicContainerManifestPathResponse,
): VerifiedDocumentWrapTarget {
  const leaf = publicPath.path.at(-1);
  if (!leaf) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Public container path for ${publicPath.containerId} is empty`,
    );
  }
  if (readManifestContainerId(leaf) !== publicPath.containerId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Public container path leaf does not match container ${publicPath.containerId}`,
    );
  }
  const containerKeyEpochId = readManifestContainerKeyEpochId(leaf);
  const containerKeyPublicKey = readManifestContainerKeyPublicKey(leaf);
  if (!containerKeyEpochId || !containerKeyPublicKey) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Public container path leaf for ${publicPath.containerId} is missing container key material`,
    );
  }
  return {
    containerId: publicPath.containerId,
    containerManifestHash: leaf.manifestHash,
    containerKeyEpochId,
    // Server-asserted epoch number cross-checked against `documentKekTargets`;
    // the signed manifest and ML-KEM wrap AAD bind `containerKeyEpochId` and
    // `containerKeyPublicKey` rather than this integer.
    containerKeyEpoch: publicPath.containerKeyEpoch,
    containerKeyPublicKey,
  };
}

export function readLinkedContainerIdsFromDocumentManifest(
  writerProjection: DocumentWriterProjectionResponse,
): string[] {
  const state = writerProjection.documentManifest.state;
  const linkedContainerIds = isPlainRecord(state)
    ? Reflect.get(state, "linkedContainerIds")
    : undefined;
  if (
    !Array.isArray(linkedContainerIds) ||
    linkedContainerIds.some(
      (containerId) =>
        typeof containerId !== "string" || containerId.length === 0,
    )
  ) {
    throw new Error("Document link-set state is invalid");
  }

  return uniqueSortedStrings(linkedContainerIds);
}

/**
 * The targets a content-key (re)wrap may address, together with each linked
 * container's verified ML-KEM-1024 wrapping public key. The server's KEK
 * target list only says which linked containers the bundle must cover; the
 * epoch and public key each envelope lands on come strictly from that
 * container's verified current head (`authorizingContainerPaths` or
 * `linkedContainerPublicPaths`), never from the unsigned server target list.
 * A listed epoch that is not the linked container's verified current head, a
 * duplicate container, or a linked container omitted from both verified path
 * lists therefore fails closed before any wrap.
 */
export function verifiedDocumentWrapTargets(input: {
  linkedContainerIds: readonly string[];
  serverTargets: readonly DocumentContentKeyTarget[];
  writerProjection: DocumentWriterProjectionResponse;
}): VerifiedDocumentWrapTarget[] {
  const verifiedByKey = new Map<string, VerifiedDocumentWrapTarget>();
  const verifiedContainerIds = new Set<string>();
  const recordTarget = (target: VerifiedDocumentWrapTarget): void => {
    if (verifiedContainerIds.has(target.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        `Document writer projection repeats container ${target.containerId}`,
      );
    }
    verifiedByKey.set(targetKey(target), target);
    verifiedContainerIds.add(target.containerId);
  };
  for (const projection of input.writerProjection.authorizingContainerPaths) {
    recordTarget(deriveDocumentTargetWithPublicKeyFromProjection(projection));
  }
  for (const publicPath of input.writerProjection.linkedContainerPublicPaths ??
    []) {
    recordTarget(deriveDocumentTargetWithPublicKeyFromPublicPath(publicPath));
  }

  const containerIds = input.serverTargets.map((target) => target.containerId);
  if (new Set(containerIds).size !== containerIds.length) {
    throw new KeyingVerificationError(
      "duplicate_entry",
      "Document content-key targets name a linked container more than once",
    );
  }
  const linkedContainerIds = uniqueSortedStrings(input.linkedContainerIds);
  const sortedContainerIds = uniqueSortedStrings(containerIds);
  if (
    sortedContainerIds.length !== linkedContainerIds.length ||
    sortedContainerIds.some((id, index) => id !== linkedContainerIds[index])
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Document content-key targets do not match the linked containers",
    );
  }

  return sortDocumentTargets(
    input.serverTargets.map((target) => {
      const verified = verifiedByKey.get(targetKey(target));
      if (verified) {
        return verified;
      }
      if (!verifiedContainerIds.has(target.containerId)) {
        throw new ProjectionDependencyUnavailableError(
          `Document writer projection omits verified path for ${describeDocumentTargetKek(target)}`,
        );
      }
      throw new KeyingVerificationError(
        "object_mismatch",
        `Document content-key target is not the verified head of ${describeDocumentTargetKek(target)}`,
      );
    }),
  );
}

export function currentDocumentTargets(
  writerProjection: DocumentWriterProjectionResponse,
  options?: { readonly allowStaleContentKeyBundle?: boolean | undefined },
): DocumentContentKeyTarget[] {
  const targets = normalizeDocumentKekTargetResponse(
    writerProjection.documentKekTargets,
  );
  if (
    options?.allowStaleContentKeyBundle &&
    writerProjection.contentKeyBundleStale === true
  ) {
    return targets;
  }
  const bundleTargets = sortDocumentTargets(
    writerProjection.contentKeyBundle.targets.map(targetEnvelopeReference),
  );

  if (
    serializeCanonical(targets, "KEK targets") !==
    serializeCanonical(bundleTargets, "content-key targets")
  ) {
    throw new Error("Document link-set content-key targets mismatch");
  }

  return targets;
}

/**
 * Reduce a single container path (root→leaf chain) to {containerId,
 * manifestHash} references. The server already stores each manifest and resolves
 * it from its own store, so a write echoes only the hashes instead of
 * re-embedding the full signed bundles it received in the writer projection.
 */
export function containerPathRefs(
  path: ContainerKeyingPathResponse["path"],
): ContainerManifestRef[] {
  return path.map((bundle) => {
    const containerId = readManifestContainerId(bundle);
    if (!containerId) {
      throw new Error("Container path manifest is missing a container id");
    }
    return { containerId, manifestHash: bundle.manifestHash };
  });
}

export function authorizingContainerPathRefs(
  writerProjection: DocumentWriterProjectionResponse,
): ContainerManifestRef[][] {
  return writerProjection.authorizingContainerPaths.map((projection) =>
    containerPathRefs(projection.path),
  );
}

export function authorizingContainerPathRefsForLinkSet(input: {
  operation: DocumentLinkSetMutationOperation;
  targetContainerId: string;
  writerProjection: DocumentWriterProjectionResponse;
}): ContainerManifestRef[][] {
  const paths = input.writerProjection.authorizingContainerPaths.filter(
    (projection) =>
      input.operation === "link" ||
      projectionLeafContainerId(projection) !== input.targetContainerId,
  );
  if (paths.length === 0) {
    throw new Error("Document link-set authorizing paths are missing");
  }

  return paths.map((projection) => containerPathRefs(projection.path));
}
