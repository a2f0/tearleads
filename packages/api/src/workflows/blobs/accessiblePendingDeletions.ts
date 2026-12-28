import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  organizationRosterProfileContainerSystemSlot,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { PendingBlobDeletion } from "@tearleads/validators/response";
import {
  getAccessManifestBundles,
  getCurrentAccessManifestHeads,
} from "../../access/read/accessManifestStore";
import { uniqueSortedStrings } from "../../utils/array";
import {
  type ContainerWriterProjectionContext,
  createContainerWriterProjectionContext,
} from "../containers/writerProjection";
import { toManifestBundleResponse } from "../containers/writerProjection/records";
import { flushVerificationMarkersAfterRead } from "../containers/writerProjection/verificationMarkers";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "../documents/storedDocumentManifestVerification";
import { resolveReadableContainerAccessBatch } from "../keyingReadAccess";
import { requireDirectOrganizationAccess } from "../organizations/access";
import {
  type CandidateBlobRow,
  loadForeignRosterProfileDocumentIds,
  queryCandidateDetachedBindings,
  queryCandidatePendingBlobs,
  toPendingBlobDeletion,
} from "./accessiblePendingDeletionQueries";
import {
  openMemberPendingDeletionCursor,
  PendingBlobDeletionsError,
  sealMemberPendingDeletionCursor,
} from "./pendingDeletionCursor";

const MAX_SCANNED_CANDIDATES = 500;
const MIN_SCAN_BATCH_SIZE = 25;

export interface AccessiblePendingDeletionPageInput {
  readonly cursor?: string | undefined;
  readonly cursorHmacKey: string;
  readonly limit: number;
  readonly maxScannedCandidates?: number | undefined;
  readonly organizationId: string;
  readonly userId: string;
}

export interface AccessiblePendingBlobDeletionPage {
  readonly blobs: PendingBlobDeletion[];
  readonly nextAfterId: string | null;
}

type ContainerAccessMap = Awaited<
  ReturnType<typeof resolveReadableContainerAccessBatch>
>;

interface VerificationScope {
  readonly context: ContainerWriterProjectionContext;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly userId: string;
  readonly verifiedDocCache: Map<string, VerifiedDocumentLinkSetManifest>;
}

async function verifyDocumentManifestInOrg(input: {
  readonly bundle: NonNullable<
    Awaited<ReturnType<typeof getAccessManifestBundles>> extends Map<
      string,
      infer V
    >
      ? V
      : never
  >;
  readonly documentId: string;
  readonly scope: VerificationScope;
}): Promise<VerifiedDocumentLinkSetManifest> {
  if (input.bundle.manifest.objectKind !== "document") {
    throw new PendingBlobDeletionsError(
      "Document manifest bundle missing",
      409,
    );
  }
  input.scope.context.verificationMarkers.seed(input.bundle);
  let verified: VerifiedDocumentLinkSetManifest;
  try {
    verified = await verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse(input.bundle),
      containerContext: input.scope.context,
      verifiedByHash: input.scope.verifiedDocCache,
    });
  } catch (error) {
    if (error instanceof StoredDocumentManifestError) {
      throw new PendingBlobDeletionsError(error.message, 409);
    }
    throw error;
  }
  if (
    verified.state.documentId !== input.documentId ||
    verified.state.organizationId !== input.scope.organizationId
  ) {
    throw new PendingBlobDeletionsError("Document manifest mismatch", 409);
  }
  return verified;
}

async function loadVerifiedCandidateDocuments(
  scope: VerificationScope,
  uniqueDocIds: readonly string[],
): Promise<{
  readonly linkedContainerIds: string[];
  readonly verifiedByDocId: Map<string, VerifiedDocumentLinkSetManifest>;
}> {
  const headsByDocId = await getCurrentAccessManifestHeads(
    "document",
    uniqueDocIds,
    scope.executor,
  );
  const manifestHashes = uniqueSortedStrings(
    Array.from(headsByDocId.values(), (head) => head.manifestHash),
  );
  const bundlesByHash = await getAccessManifestBundles(
    manifestHashes,
    scope.executor,
  );
  const verifiedByDocId = new Map<string, VerifiedDocumentLinkSetManifest>();
  const linkedContainerIds: string[] = [];

  for (const documentId of uniqueDocIds) {
    const head = headsByDocId.get(documentId);
    if (!head || head.organizationId !== scope.organizationId) continue;
    const bundle = bundlesByHash.get(head.manifestHash);
    if (!bundle) {
      throw new PendingBlobDeletionsError(
        "Document manifest bundle missing",
        409,
      );
    }
    const verified = await verifyDocumentManifestInOrg({
      bundle,
      documentId,
      scope,
    });
    verifiedByDocId.set(documentId, verified);
    linkedContainerIds.push(...verified.state.linkedContainerIds);
  }
  return { linkedContainerIds, verifiedByDocId };
}

function containerAllowsDocumentRead(input: {
  readonly access: Extract<
    ContainerAccessMap extends Map<string, infer Entry> ? Entry : never,
    { readonly status: "fulfilled" }
  >["value"];
  readonly isForeignRosterProfile: boolean;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
}): boolean {
  const leafState = input.access.verifiedPath.at(-1)?.state;
  if (!leafState || leafState.organizationId !== input.organizationId) {
    return false;
  }
  if (!input.isForeignRosterProfile) return true;
  return (
    leafState.systemSlot === input.rosterProfileSystemSlot &&
    input.access.accessLevel === "admin"
  );
}

function evaluateDocumentReadability(input: {
  readonly containerAccessById: ContainerAccessMap;
  readonly isForeignRosterProfile: boolean;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly verified: VerifiedDocumentLinkSetManifest;
}): boolean {
  let integrityConflict: string | null = null;
  for (const containerId of input.verified.state.linkedContainerIds) {
    const result = input.containerAccessById.get(containerId);
    if (!result) continue;
    if (result.status === "rejected") {
      if (result.reason.status === 409) {
        integrityConflict ??= result.reason.message;
      }
      continue;
    }
    if (
      containerAllowsDocumentRead({
        access: result.value,
        isForeignRosterProfile: input.isForeignRosterProfile,
        organizationId: input.organizationId,
        rosterProfileSystemSlot: input.rosterProfileSystemSlot,
      })
    ) {
      return true;
    }
  }
  if (integrityConflict !== null) {
    throw new PendingBlobDeletionsError(integrityConflict, 409);
  }
  return false;
}

async function verifyReadableCandidateDocuments(
  scope: VerificationScope,
  documentIds: readonly string[],
): Promise<Set<string>> {
  const uniqueDocIds = uniqueSortedStrings(documentIds);
  if (uniqueDocIds.length === 0) return new Set();

  const { linkedContainerIds, verifiedByDocId } =
    await loadVerifiedCandidateDocuments(scope, uniqueDocIds);
  const uniqueContainerIds = uniqueSortedStrings(linkedContainerIds);
  const [containerAccessById, foreignRosterProfileDocIds] = await Promise.all([
    uniqueContainerIds.length === 0
      ? Promise.resolve<ContainerAccessMap>(new Map())
      : resolveReadableContainerAccessBatch({
          containerIds: uniqueContainerIds,
          context: scope.context,
          executor: scope.executor,
          minimumAccessLevel: "read",
          userId: scope.userId,
        }),
    loadForeignRosterProfileDocumentIds({
      documentIds: Array.from(verifiedByDocId.keys()),
      executor: scope.executor,
      organizationId: scope.organizationId,
      userId: scope.userId,
    }),
  ]);

  const readableDocIds = new Set<string>();
  for (const [documentId, verified] of verifiedByDocId) {
    const readable = evaluateDocumentReadability({
      containerAccessById,
      isForeignRosterProfile: foreignRosterProfileDocIds.has(documentId),
      organizationId: scope.organizationId,
      rosterProfileSystemSlot: scope.rosterProfileSystemSlot,
      verified,
    });
    if (readable) readableDocIds.add(documentId);
  }
  return readableDocIds;
}

async function verifyCandidateBatch(
  scope: VerificationScope,
  candidates: readonly CandidateBlobRow[],
): Promise<PendingBlobDeletion[]> {
  const bindingsByBlobId = await queryCandidateDetachedBindings({
    blobIds: candidates.map((row) => row.blobId),
    executor: scope.executor,
    organizationId: scope.organizationId,
    rosterProfileSystemSlot: scope.rosterProfileSystemSlot,
    userId: scope.userId,
  });
  const readableDocIds = await verifyReadableCandidateDocuments(
    scope,
    Array.from(bindingsByBlobId.values()).flat(),
  );
  return candidates
    .filter((candidate) =>
      (bindingsByBlobId.get(candidate.blobId) ?? []).some((docId) =>
        readableDocIds.has(docId),
      ),
    )
    .map(toPendingBlobDeletion);
}

async function collectAccessiblePendingPage(input: {
  readonly cursorHmacKey: string;
  readonly initialAfterId: string | undefined;
  readonly limit: number;
  readonly maxScannedCandidates: number;
  readonly scope: VerificationScope;
}): Promise<AccessiblePendingBlobDeletionPage> {
  let scanAfterId = input.initialAfterId;
  let scanned = 0;
  let exhausted = false;
  const verified: PendingBlobDeletion[] = [];

  while (
    verified.length <= input.limit &&
    scanned < input.maxScannedCandidates
  ) {
    const remainingNeeded = input.limit + 1 - verified.length;
    const batchSize = Math.min(
      Math.max(remainingNeeded, MIN_SCAN_BATCH_SIZE),
      input.maxScannedCandidates - scanned,
    );
    const candidates = await queryCandidatePendingBlobs({
      afterId: scanAfterId,
      batchSize,
      executor: input.scope.executor,
      organizationId: input.scope.organizationId,
      rosterProfileSystemSlot: input.scope.rosterProfileSystemSlot,
      userId: input.scope.userId,
    });
    if (candidates.length === 0) {
      exhausted = true;
      break;
    }
    scanned += candidates.length;
    scanAfterId = candidates.at(-1)?.blobId;
    verified.push(...(await verifyCandidateBatch(input.scope, candidates)));
    if (candidates.length < batchSize) {
      exhausted = true;
      break;
    }
  }

  const hasMoreVerified = verified.length > input.limit;
  const rows = hasMoreVerified ? verified.slice(0, input.limit) : verified;
  const cursorAnchorId = hasMoreVerified
    ? (rows.at(-1)?.blobId ?? null)
    : !exhausted && scanAfterId !== undefined
      ? scanAfterId
      : null;

  return {
    blobs: rows,
    nextAfterId:
      cursorAnchorId === null
        ? null
        : sealMemberPendingDeletionCursor({
            afterId: cursorAnchorId,
            cursorHmacKey: input.cursorHmacKey,
            organizationId: input.scope.organizationId,
            userId: input.scope.userId,
          }),
  };
}

export async function runListAccessiblePendingBlobDeletionsWorkflow(
  db: ApiDatabase,
  input: AccessiblePendingDeletionPageInput,
): Promise<AccessiblePendingBlobDeletionPage> {
  const limit = Math.min(100, Math.max(1, Math.trunc(input.limit)));
  const maxScannedCandidates = Math.max(
    1,
    Math.min(
      MAX_SCANNED_CANDIDATES,
      Math.trunc(input.maxScannedCandidates ?? MAX_SCANNED_CANDIDATES),
    ),
  );
  const rosterProfileSystemSlot = organizationRosterProfileContainerSystemSlot(
    input.organizationId,
  );
  let markersToFlush:
    | ContainerWriterProjectionContext["verificationMarkers"]
    | null = null;

  const page = await db.transaction(
    async (tx) => {
      // Verify current org membership and 2FA standing before opening the
      // cursor so outsiders cannot use cursor decryption as an oracle.
      await requireDirectOrganizationAccess({
        executor: tx,
        organizationId: input.organizationId,
        requireAdmin: false,
        userId: input.userId,
      });

      const initialAfterId =
        input.cursor === undefined
          ? undefined
          : openMemberPendingDeletionCursor({
              cursor: input.cursor,
              cursorHmacKey: input.cursorHmacKey,
              organizationId: input.organizationId,
              userId: input.userId,
            });

      const context = createContainerWriterProjectionContext(tx);
      markersToFlush = context.verificationMarkers;
      return collectAccessiblePendingPage({
        cursorHmacKey: input.cursorHmacKey,
        initialAfterId,
        limit,
        maxScannedCandidates,
        scope: {
          context,
          executor: tx,
          organizationId: input.organizationId,
          rosterProfileSystemSlot,
          userId: input.userId,
          verifiedDocCache: new Map(),
        },
      });
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );

  if (markersToFlush) {
    await flushVerificationMarkersAfterRead(markersToFlush, db);
  }
  return page;
}
