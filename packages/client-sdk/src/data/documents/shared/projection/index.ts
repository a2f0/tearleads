import type {
  DocumentContentKeyTarget,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  type DocumentWriterProjectionAuthorization,
  type PrincipalPolicyCache,
  verifyDocumentWriterProjectionAuthorization,
} from "../../../keyingProjectionVerification";
import { throwKeyingVerificationShapeFailure } from "../../../keyingProjectionVerification/error";
import { openPrincipalPolicyBundleReader } from "../../../persistence/principalPolicy/principalPolicyBundleRepository";
import { errorMessage } from "../../../shared/errorMessage";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import {
  assertDocumentManifestBundleConsistent,
  normalizeDocumentKekTargetResponse,
  sortDocumentTargets,
  targetEnvelopeReference,
  targetKey,
  uniqueSortedStrings,
} from "../readers";
import {
  currentDocumentTargets,
  deriveDocumentTargetFromProjection,
  deriveDocumentTargetWithPublicKeyFromPublicPath,
  readLinkedContainerIdsFromDocumentManifest,
} from "./projectionTargets";

export { unwrapContainerKekPath } from "../containerKek/containerKekPath";
export { ContainerKekHistoryUnavailableError } from "../containerKek/containerKekPathHistory";
export {
  assertDocumentCreateSignedBy,
  assertDocumentCreateSigner,
  readServedDocumentCreate,
} from "./documentCreateSigner";
export { shouldRetryWithFreshProjection } from "./freshProjectionRetry";
export {
  buildRotatedDocumentContentKeyBundle,
  collectContainerKeksForDocumentSync,
  DocumentContentKeyUnavailableError,
  DocumentHistoryUnavailableError,
  unwrapContentKeyTargetForKind,
  unwrapDocumentContentKeyFromBundle,
  unwrapDocumentContentKeyFromWriterProjection,
  unwrapDocumentContentKeyTarget,
  wrapDocumentContentKeyForCreate,
} from "./projectionContentKeys";
export {
  authorizingContainerPathRefs,
  authorizingContainerPathRefsForLinkSet,
  containerPathRefs,
  currentDocumentTargets,
  deriveDocumentCreateTargets,
  deriveDocumentTargetFromProjection,
  deriveDocumentTargetWithPublicKeyFromProjection,
  deriveDocumentTargetWithPublicKeyFromPublicPath,
  mergeTargetEnvelopes,
  readLinkedContainerIdsFromDocumentManifest,
  type VerifiedDocumentWrapTarget,
  verifiedDocumentWrapTargets,
} from "./projectionTargets";

import type { ProjectionVerificationOptions } from "./projectionVerificationOptions";
import { resolveProjectionVerifier } from "./projectionVerificationOptions";

function assertSortedStringsEqual(
  left: readonly string[],
  right: readonly string[],
  message: string,
): void {
  if (
    left.length !== right.length ||
    left.some((value, index) => value !== right[index])
  ) {
    throw new Error(message);
  }
}

function assertAuthorizingContainerPathsMatchDocumentTargets(input: {
  targets: readonly DocumentContentKeyTarget[];
  writerProjection: DocumentWriterProjectionResponse;
}): void {
  if (input.writerProjection.authorizingContainerPaths.length === 0) {
    throw new Error("Document writer projection authorization paths missing");
  }

  const targetKeys = new Set(input.targets.map(targetKey));
  for (const [
    index,
    projection,
  ] of input.writerProjection.authorizingContainerPaths.entries()) {
    let projectionTarget: DocumentContentKeyTarget;
    try {
      projectionTarget = deriveDocumentTargetFromProjection(projection);
    } catch (error) {
      throw new Error(
        `Document writer projection authorization path[${index}] is invalid: ${errorMessage(error)}`,
      );
    }

    if (targetKeys.has(targetKey(projectionTarget))) {
      continue;
    }

    // Bind server-supplied KEK paths to committed document targets before
    // using any unwrapped path KEK for document content-key material.
    throw new Error(
      `Document writer projection authorization path[${index}] is not a document target`,
    );
  }
}

function assertLinkedContainerPublicPathsMatchDocumentTargets(input: {
  targets: readonly DocumentContentKeyTarget[];
  writerProjection: DocumentWriterProjectionResponse;
}): void {
  const publicPaths = input.writerProjection.linkedContainerPublicPaths;
  if (!publicPaths?.length) return;
  const targetKeys = new Set(input.targets.map(targetKey));
  const seenContainerIds = new Set(
    input.writerProjection.authorizingContainerPaths.map(
      (path) => path.containerId,
    ),
  );
  for (const [index, entry] of publicPaths.entries()) {
    if (seenContainerIds.has(entry.containerId)) {
      throw new Error(
        `Document writer projection linked container public path[${index}] duplicates container ${entry.containerId}`,
      );
    }
    seenContainerIds.add(entry.containerId);
    const publicTarget = deriveDocumentTargetWithPublicKeyFromPublicPath(entry);
    if (!targetKeys.has(targetKey(publicTarget))) {
      throw new Error(
        `Document writer projection linked container public path[${index}] is not a document target`,
      );
    }
  }
}

function assertDocumentTargetsCoverLinkedContainers(
  targets: readonly DocumentContentKeyTarget[],
  writerProjection: DocumentWriterProjectionResponse,
): void {
  // One target per linked container: a second epoch for the same container
  // would let a re-wrap land on a KEK a revoked member still holds.
  if (
    new Set(targets.map((target) => target.containerId)).size !== targets.length
  ) {
    throw new Error(
      "Document writer projection targets name a linked container more than once",
    );
  }
  assertSortedStringsEqual(
    uniqueSortedStrings(targets.map((target) => target.containerId)),
    readLinkedContainerIdsFromDocumentManifest(writerProjection),
    "Document writer projection targets do not match linked containers",
  );
  assertSortedStringsEqual(
    uniqueSortedStrings(
      writerProjection.documentKekTargets.linkedContainerManifestHashes,
    ),
    uniqueSortedStrings(targets.map((target) => target.containerManifestHash)),
    "Document writer projection target manifest summary mismatch",
  );
  assertSortedStringsEqual(
    uniqueSortedStrings(
      writerProjection.documentKekTargets.linkedContainerKeyEpochIds,
    ),
    uniqueSortedStrings(targets.map((target) => target.containerKeyEpochId)),
    "Document writer projection target KEK summary mismatch",
  );
}

async function assertProjectionContentKeyBundleConsistent(
  writerProjection: DocumentWriterProjectionResponse,
  staleContentKeyBundle: boolean,
): Promise<void> {
  const { manifestHash } = writerProjection.documentManifest;
  // A stale bundle may lag the link-set head, but it must still descend from
  // this document's manifest chain.
  if (
    writerProjection.contentKeyBundle.linkSetManifestHash !== manifestHash &&
    (!staleContentKeyBundle ||
      !writerProjection.documentManifestHistory.some(
        (bundle) =>
          bundle.manifestHash ===
          writerProjection.contentKeyBundle.linkSetManifestHash,
      ))
  ) {
    throw new Error("Document writer projection link manifest mismatch");
  }

  if (!staleContentKeyBundle) {
    if (
      writerProjection.documentKekTargets.documentKeyTargetHash !==
      writerProjection.contentKeyBundle.targetHash
    ) {
      throw new Error("Document writer projection target hash mismatch");
    }
    return;
  }

  // The stale bundle cannot match the current targets; pin it to its own
  // canonical hash instead so a tampered envelope set still fails closed.
  const staleBundleTargetHash = await computeDocumentContentKeyTargetHash(
    sortDocumentTargets(
      writerProjection.contentKeyBundle.targets.map(targetEnvelopeReference),
    ),
  );
  if (staleBundleTargetHash !== writerProjection.contentKeyBundle.targetHash) {
    throw new Error(
      "Document writer projection stale bundle target hash is not canonical",
    );
  }
}

async function assertDocumentWriterProjectionConsistentInternal(
  writerProjection: DocumentWriterProjectionResponse,
  input: ProjectionVerificationOptions & {
    /**
     * Accept a projection whose content-key bundle is marked stale (wrapped
     * to superseded KEK targets after e.g. a revoke rotation). Document sync
     * opts in to heal the bundle. Attachment reads opt in because their DEK
     * is independent and opens through verified retained container KEKs.
     */
    allowStaleContentKeyBundle?: boolean | undefined;
    execSql?: ExecSql | undefined;
    persistVerificationCheckpoints?: boolean | undefined;
    onVerifiedAuthorization?:
      | ((authorization: DocumentWriterProjectionAuthorization) => void)
      | undefined;
    principalPolicyCache?: PrincipalPolicyCache | undefined;
    stillCurrent?: (() => boolean) | undefined;
    verifiedByHash?: Map<string, VerifiedContainerAccessManifest> | undefined;
  },
): Promise<DocumentContentKeyTarget[]> {
  const resolveProjectionUserKey = resolveProjectionVerifier(
    input,
    "Document writer projection",
  );
  if (
    input.trustedLocalProjection !== true &&
    resolveProjectionUserKey !== null
  ) {
    const authorization = await verifyDocumentWriterProjectionAuthorization({
      execSql: input.execSql,
      openPrincipalPolicyBundleReader,
      persistVerificationCheckpoints: input.persistVerificationCheckpoints,
      principalPolicyCache: input.principalPolicyCache,
      projection: writerProjection,
      resolveUserKey: resolveProjectionUserKey,
      stillCurrent: input.stillCurrent,
      verifiedByHash: input.verifiedByHash,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    });
    input.onVerifiedAuthorization?.(authorization);
  }

  const staleContentKeyBundle = writerProjection.contentKeyBundleStale === true;
  if (staleContentKeyBundle && input.allowStaleContentKeyBundle !== true) {
    throw new Error("Document writer projection content-key bundle is stale");
  }

  const manifestIdentity = await assertDocumentManifestBundleConsistent({
    bundle: writerProjection.documentManifest,
    label: "Document writer projection manifest",
  });
  const { documentId } = manifestIdentity;
  if (
    writerProjection.documentId !== documentId ||
    writerProjection.documentKekTargets.documentId !== documentId ||
    writerProjection.contentKeyBundle.documentId !== documentId
  ) {
    throw new Error("Document writer projection document id mismatch");
  }
  if (
    writerProjection.documentKekTargets.linkSetManifestHash !==
    writerProjection.documentManifest.manifestHash
  ) {
    throw new Error("Document writer projection link manifest mismatch");
  }
  await assertProjectionContentKeyBundleConsistent(
    writerProjection,
    staleContentKeyBundle,
  );

  const targets = staleContentKeyBundle
    ? normalizeDocumentKekTargetResponse(writerProjection.documentKekTargets)
    : currentDocumentTargets(writerProjection);
  const canonicalTargetHash =
    await computeDocumentContentKeyTargetHash(targets);
  if (
    canonicalTargetHash !==
    writerProjection.documentKekTargets.documentKeyTargetHash
  ) {
    throw new Error("Document writer projection target hash is not canonical");
  }

  assertDocumentTargetsCoverLinkedContainers(targets, writerProjection);
  assertAuthorizingContainerPathsMatchDocumentTargets({
    targets,
    writerProjection,
  });
  assertLinkedContainerPublicPathsMatchDocumentTargets({
    targets,
    writerProjection,
  });

  return targets;
}

export async function assertDocumentWriterProjectionConsistent(
  ...input: Parameters<typeof assertDocumentWriterProjectionConsistentInternal>
): ReturnType<typeof assertDocumentWriterProjectionConsistentInternal> {
  try {
    return await assertDocumentWriterProjectionConsistentInternal(...input);
  } catch (error) {
    throwKeyingVerificationShapeFailure(error);
  }
}
