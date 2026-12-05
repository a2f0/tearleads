import {
  type DatabaseSession,
  gatherWithExecutor,
} from "@tearleads/api-shared/postgres";
import type { DocumentLinkSetManifestState } from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionResponse,
  PublicContainerManifestPathResponse,
} from "@tearleads/validators/response";
import { DOCUMENT_PROJECTION_ERROR_CODES } from "@tearleads/validators/response";
import { listDocumentContentWriteDependencyHashes } from "../../access/read/contentWriteDependencies";
import {
  DocumentKekTargetError,
  resolveCurrentDocumentKekTargets,
} from "../../access/read/documentKekTargets";
import { uniqueSortedStrings } from "../../utils/array";
import {
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  loadContainerAccessPath,
} from "../containers/writerProjection";
import {
  toContentKeyBundleResponse,
  toDocumentKekTargetsResponse,
} from "./mutations/shared/records";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "./storedDocumentManifestVerification";
import { readDocumentManifestDocumentId } from "./writerProjectionBundleFields";
import { resolveAuthorizingContainerPathCandidates } from "./writerProjectionContainerPaths";
import { loadWriterProjectionContentKey } from "./writerProjectionContentKey";
import { DocumentWriterProjectionError } from "./writerProjectionError";
import {
  type LoadedProjectionManifestBundle,
  loadDocumentContainerDependencyMaterial,
  loadDocumentManifestHistory,
} from "./writerProjectionManifestDependencies";

export { DocumentWriterProjectionError } from "./writerProjectionError";

function projectionError(message: string): DocumentWriterProjectionError {
  return new DocumentWriterProjectionError(message, 409);
}

async function loadDocumentWriterProjectionVerificationMaterial(input: {
  readonly additionalContainerHistoryManifestHashes?:
    | readonly string[]
    | undefined;
  readonly additionalDependencyManifestHashes?: readonly string[] | undefined;
  readonly documentManifest: AccessManifestBundleWireResponse;
  readonly executor: DatabaseSession;
}): Promise<
  Pick<
    DocumentWriterProjectionResponse,
    | "documentContainerManifestHistory"
    | "documentManifestContainerPaths"
    | "documentManifestHistory"
  >
> {
  const manifestCache = new Map<string, LoadedProjectionManifestBundle>();
  manifestCache.set(input.documentManifest.manifestHash, {
    bundle: input.documentManifest,
    objectKind: "document",
  });
  const documentManifestHistory = await loadDocumentManifestHistory({
    ...input,
    manifestCache,
  });
  const writeDependencies = await listDocumentContentWriteDependencyHashes(
    readDocumentManifestDocumentId(input.documentManifest.state),
    input.executor,
    { includeContentKeyBundles: true },
  );
  const containerMaterial = await loadDocumentContainerDependencyMaterial({
    ...input,
    additionalContainerHistoryManifestHashes:
      input.additionalContainerHistoryManifestHashes,
    additionalDependencyManifestHashes: uniqueSortedStrings([
      ...writeDependencies,
      ...(input.additionalDependencyManifestHashes ?? []),
    ]),
    documentManifestHistory,
    manifestCache,
  });

  return {
    documentManifestHistory,
    ...containerMaterial,
  };
}

/**
 * Loads live current root-to-leaf public manifest paths for co-linked
 * containers the caller has no read/write access to (#3588 Option 2B).
 * Returns ONLY public signed manifests (zero KEKs, wraps, keyrings, or
 * metadata documents) so any authorized writer can verify whole-path KEK
 * currency and wrap content keys under ML-KEM-1024 without cross-boundary
 * secret exposure.
 */
async function resolveLinkedContainerPublicPaths(input: {
  readonly containerIds: readonly string[];
  readonly context: ContainerWriterProjectionContext;
  readonly documentKekTargets: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargets>
  >;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<PublicContainerManifestPathResponse[]> {
  if (input.containerIds.length === 0) return [];
  const targetsByContainerId = new Map(
    input.documentKekTargets.targets.map((target) => [
      target.containerId,
      target,
    ]),
  );
  return gatherWithExecutor(
    input.executor,
    uniqueSortedStrings(input.containerIds),
    async (containerId): Promise<PublicContainerManifestPathResponse> => {
      const target = targetsByContainerId.get(containerId);
      if (!target) {
        throw new DocumentWriterProjectionError(
          "Document linked container KEK target missing",
          409,
          DOCUMENT_PROJECTION_ERROR_CODES.kekTargetsUnavailable,
        );
      }
      let accessPath: Awaited<ReturnType<typeof loadContainerAccessPath>>;
      try {
        accessPath = await loadContainerAccessPath(input.context, containerId);
      } catch (error) {
        if (error instanceof ContainerWriterProjectionError) {
          throw new DocumentWriterProjectionError(
            error.message,
            error.status === 404 ? 409 : error.status,
            DOCUMENT_PROJECTION_ERROR_CODES.kekTargetsUnavailable,
          );
        }
        throw error;
      }
      const leaf = accessPath.verifiedPath.at(-1);
      if (
        !leaf ||
        leaf.state.containerId !== containerId ||
        leaf.state.organizationId !== input.organizationId ||
        leaf.manifestHash !== target.containerManifestHash ||
        leaf.state.containerKeyEpochId !== target.containerKeyEpochId ||
        leaf.state.containerKeyPublicKey === null
      ) {
        throw new DocumentWriterProjectionError(
          "Linked container public path does not match current KEK target",
          409,
          DOCUMENT_PROJECTION_ERROR_CODES.kekTargetsUnavailable,
        );
      }
      return {
        containerId,
        containerKeyEpoch: target.containerKeyEpoch,
        path: accessPath.path,
      };
    },
  );
}

async function resolveAuthorizingContainerPaths(input: {
  readonly containerIds: readonly string[];
  readonly context: ContainerWriterProjectionContext;
  readonly executor: DatabaseSession;
  readonly userId: string;
}) {
  const candidates = await resolveAuthorizingContainerPathCandidates(input);
  if (candidates.paths.length === 0) {
    throw new DocumentWriterProjectionError("Forbidden", 403);
  }

  return candidates;
}

async function loadDocumentWriterProjectionManifestState(input: {
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentManifest: AccessManifestBundleWireResponse;
  readonly expectedSingleLinkedContainerId?: string | undefined;
}): Promise<DocumentLinkSetManifestState> {
  let documentState: DocumentLinkSetManifestState;
  try {
    documentState = (
      await verifyStoredDocumentManifest({
        bundle: input.documentManifest,
        containerContext: input.containerProjectionContext,
      })
    ).state;
  } catch (error) {
    if (error instanceof StoredDocumentManifestError) {
      throw new DocumentWriterProjectionError(error.message, 409);
    }
    throw error;
  }
  if (
    input.expectedSingleLinkedContainerId !== undefined &&
    (documentState.linkedContainerIds.length !== 1 ||
      documentState.linkedContainerIds[0] !==
        input.expectedSingleLinkedContainerId)
  ) {
    throw new DocumentWriterProjectionError(
      "Container metadata document link set does not match its container",
      409,
    );
  }
  return documentState;
}

async function resolveDocumentTargetsAndAuthorizingPaths(input: {
  readonly authorizingContainerPathsOverride?:
    | DocumentWriterProjectionResponse["authorizingContainerPaths"]
    | undefined;
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly linkedContainerIds: readonly string[];
  readonly userId: string;
}) {
  try {
    // Run sequentially: this projection always executes inside a transaction,
    // so both reads share one pinned connection. Issuing them concurrently
    // only trips pg's already-executing-query deprecation without parallelism.
    const documentKekTargets = await resolveCurrentDocumentKekTargets(
      input.documentId,
      input.executor,
      true,
    );
    const authorizing = input.authorizingContainerPathsOverride
      ? (() => {
          if (input.linkedContainerIds.length !== 1) {
            throw new DocumentWriterProjectionError(
              "Authorizing container path override requires a single-linked document",
              409,
            );
          }
          return {
            hasWriteAccess: false,
            paths: input.authorizingContainerPathsOverride,
          };
        })()
      : await resolveAuthorizingContainerPaths({
          containerIds: input.linkedContainerIds,
          context: input.containerProjectionContext,
          executor: input.executor,
          userId: input.userId,
        });
    return { authorizing, documentKekTargets };
  } catch (error) {
    if (error instanceof DocumentKekTargetError) {
      // The coded existence check above already ran, so a 404 here (e.g. a
      // link-set head that vanished mid-projection) is not proof of deletion;
      // keep it away from the client's 404-triggered wipe.
      throw new DocumentWriterProjectionError(
        error.message,
        error.status === 404 ? 409 : error.status,
        DOCUMENT_PROJECTION_ERROR_CODES.kekTargetsUnavailable,
      );
    }
    throw error;
  }
}

export async function resolveDocumentWriterProjectionWithoutPolicyEvidence(input: {
  readonly authorizingContainerPathsOverride?:
    | DocumentWriterProjectionResponse["authorizingContainerPaths"]
    | undefined;
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly documentManifest: AccessManifestBundleWireResponse;
  readonly expectedSingleLinkedContainerId?: string | undefined;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<{
  readonly organizationId: string;
  readonly projection: Omit<DocumentWriterProjectionResponse, "policyEvidence">;
}> {
  const { containerProjectionContext, documentManifest } = input;
  const documentState = await loadDocumentWriterProjectionManifestState({
    containerProjectionContext,
    documentManifest,
    expectedSingleLinkedContainerId: input.expectedSingleLinkedContainerId,
  });
  const { authorizing, documentKekTargets } =
    await resolveDocumentTargetsAndAuthorizingPaths({
      authorizingContainerPathsOverride:
        input.authorizingContainerPathsOverride,
      containerProjectionContext,
      documentId: input.documentId,
      executor: input.executor,
      linkedContainerIds: documentState.linkedContainerIds,
      userId: input.userId,
    });
  const authorizingContainerPaths = authorizing.paths;
  const contentKeyBundle = await loadWriterProjectionContentKey(
    input.executor,
    input.documentId,
    documentKekTargets,
  );
  const authorizingContainerIds = new Set(
    authorizingContainerPaths.map((path) => path.containerId),
  );
  // Serve co-linked public paths only to authorized writers (write/admin on at
  // least one linked container); read-only members only need their own
  // authorizing paths to decrypt content and never wrap new content keys.
  const publicOnlyContainerIds = authorizing.hasWriteAccess
    ? documentState.linkedContainerIds.filter(
        (containerId) => !authorizingContainerIds.has(containerId),
      )
    : [];
  const linkedContainerPublicPaths = await resolveLinkedContainerPublicPaths({
    containerIds: publicOnlyContainerIds,
    context: containerProjectionContext,
    documentKekTargets,
    executor: input.executor,
    organizationId: documentState.organizationId,
  });
  const verificationMaterial =
    await loadDocumentWriterProjectionVerificationMaterial({
      additionalContainerHistoryManifestHashes:
        linkedContainerPublicPaths.flatMap((entry) =>
          entry.path.map((bundle) => bundle.manifestHash),
        ),
      additionalDependencyManifestHashes: [
        ...contentKeyBundle.bundle.signedBundle.openingContainerManifestHashes,
        ...contentKeyBundle.bundle.signedBundle.authorizingManifestHashes,
        ...contentKeyBundle.bundle.targets.map(
          (target) => target.containerManifestHash,
        ),
      ],
      documentManifest,
      executor: input.executor,
    });

  return {
    organizationId: documentState.organizationId,
    projection: {
      documentId: input.documentId,
      documentManifest,
      ...verificationMaterial,
      documentKekTargets: toDocumentKekTargetsResponse(documentKekTargets),
      contentKeyBundle: toContentKeyBundleResponse(
        contentKeyBundle.bundle,
        projectionError,
      ),
      ...(contentKeyBundle.stale
        ? { contentKeyBundleStale: true as const }
        : {}),
      authorizingContainerPaths,
      ...(linkedContainerPublicPaths.length > 0
        ? { linkedContainerPublicPaths }
        : {}),
    },
  };
}
