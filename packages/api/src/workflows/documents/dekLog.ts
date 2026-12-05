import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import type { DocumentContentKeyKeyring } from "@tearleads/crypto";
import type { DocumentDekLogResponse } from "@tearleads/validators/response";
import { DOCUMENT_DEK_LOG_PAGE_LIMIT } from "@tearleads/validators/util";
import {
  type DocumentContentKeyTargetEnvelope,
  getDocumentContentKeyEpochKeyring,
  getLatestDocumentContentKeyEpoch,
  listDocumentContentKeyEpochPage,
  listDocumentContentKeyTargetsByEpochIds,
} from "../../access/read/documentContentKeyStore";
import { copyProjectionRecord } from "../../keyingProjectionSchemas";
import { uniqueSortedStrings } from "../../utils/array";
import { createContainerWriterProjectionContext } from "../containers/writerProjection";
import { loadCurrentDocumentManifestBundle } from "./documentManifestBundle";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "./storedDocumentManifestVerification";
import { resolveAuthorizingContainerPathCandidates } from "./writerProjectionContainerPaths";
import { DocumentWriterProjectionError } from "./writerProjectionError";

function projectionError(message: string): DocumentWriterProjectionError {
  return new DocumentWriterProjectionError(message, 409);
}

function toLogEpochResponse(input: {
  readonly epoch: Awaited<
    ReturnType<typeof listDocumentContentKeyEpochPage>
  >["epochs"][number];
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}): DocumentDekLogResponse["epochs"][number] {
  return {
    contentKeyCommitment: input.epoch.contentKeyCommitment,
    contentKeyEpoch: input.epoch.contentKeyEpoch,
    linkSetManifestHash: input.epoch.linkSetManifestHash,
    predecessorBridge: input.epoch.predecessorBridge
      ? { ...input.epoch.predecessorBridge }
      : null,
    sealedKeyring: input.sealedKeyring ? { ...input.sealedKeyring } : null,
    signedBundle: {
      ...input.epoch.signedBundle,
      authorizingManifestHashes: [
        ...input.epoch.signedBundle.authorizingManifestHashes,
      ],
      openingContainerManifestHashes: [
        ...input.epoch.signedBundle.openingContainerManifestHashes,
      ],
    },
    targetHash: input.epoch.targetHash,
    targets: input.targets.map((target) => ({
      containerId: target.containerId,
      containerManifestHash: target.containerManifestHash,
      containerKeyEpochId: target.containerKeyEpochId,
      containerKeyEpoch: target.containerKeyEpoch,
      wrappedKey: target.wrappedKey,
      wrappingMetadata: copyProjectionRecord(
        target.wrappingMetadata,
        "Document content-key target wrapping metadata",
        projectionError,
      ),
    })),
  };
}

/**
 * Serves a document's append-only DEK rotation log (#3588 Option C1): each
 * epoch carries its write-once signed content-key bundle, predecessor bridge,
 * and retained container wraps filtered to the caller's authorizing containers,
 * plus at most one sealed DEK keyring named by `keyringForEpoch`.
 *
 * Mirrors `runContainerKekLogWorkflow`: SQL bounds each page to
 * `DOCUMENT_DEK_LOG_PAGE_LIMIT` rows, selects `sealed_keyring` only when
 * `keyringForEpoch` hits this page, and scopes target wraps in SQL so
 * inaccessible or unlinked co-linked containers are never disclosed.
 */
export async function runDocumentDekLogWorkflow(
  db: ApiDatabase,
  input: {
    readonly afterKeyEpoch: number;
    readonly documentId: string;
    readonly keyringForEpoch: number;
    readonly userId: string;
  },
): Promise<DocumentDekLogResponse> {
  return db.transaction(async (tx) => {
    const context = createContainerWriterProjectionContext(tx);
    const documentManifest = await loadCurrentDocumentManifestBundle(
      tx,
      input.documentId,
      context.verificationMarkers,
    );
    let linkedContainerIds: readonly string[];
    try {
      linkedContainerIds = (
        await verifyStoredDocumentManifest({
          bundle: documentManifest,
          containerContext: context,
        })
      ).state.linkedContainerIds;
    } catch (error) {
      if (error instanceof StoredDocumentManifestError) {
        throw new DocumentWriterProjectionError(error.message, 409);
      }
      throw error;
    }
    const candidates = await resolveAuthorizingContainerPathCandidates({
      containerIds: linkedContainerIds,
      context,
      executor: tx,
      userId: input.userId,
    });
    if (candidates.paths.length === 0) {
      throw new DocumentWriterProjectionError("Forbidden", 403);
    }
    const latestEpoch = await getLatestDocumentContentKeyEpoch(
      input.documentId,
      tx,
    );
    if (latestEpoch === null) {
      throw new DocumentWriterProjectionError(
        "Document content-key bundle missing",
        409,
      );
    }
    const { epochs: page, hasMore } = await listDocumentContentKeyEpochPage(
      {
        afterKeyEpoch: input.afterKeyEpoch,
        documentId: input.documentId,
        limit: DOCUMENT_DEK_LOG_PAGE_LIMIT,
      },
      tx,
    );
    const requestedEpoch = page.find(
      (epoch) => epoch.contentKeyEpoch === input.keyringForEpoch,
    );
    const requestedKeyring = requestedEpoch
      ? await getDocumentContentKeyEpochKeyring(requestedEpoch.id, tx)
      : null;
    const authorizedContainerIds = uniqueSortedStrings(
      candidates.paths.map((path) => path.containerId),
    );
    const targetsByEpochId = await listDocumentContentKeyTargetsByEpochIds(
      page.map((epoch) => epoch.id),
      tx,
      { containerIds: authorizedContainerIds },
    );

    return {
      documentId: input.documentId,
      epochs: page.map((epoch) =>
        toLogEpochResponse({
          epoch,
          sealedKeyring:
            epoch.id === requestedEpoch?.id ? requestedKeyring : null,
          targets: targetsByEpochId.get(epoch.id) ?? [],
        }),
      ),
      hasMore,
    };
  });
}
