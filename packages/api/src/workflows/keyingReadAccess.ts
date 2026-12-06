import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  attachmentBindings,
  blobContentWriteHeaders,
  blobs,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  type DocumentLinkSetManifestState,
  type PrincipalPolicyAuthorization,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import type { ReferencedPrincipalStateResponse } from "@tearleads/validators/response";
import { and, eq, exists, isNotNull, isNull, sql } from "drizzle-orm";
import {
  getAccessManifestBundle,
  getCurrentAccessManifestHead,
} from "../access/read/accessManifestStore";
import { uniqueSortedStrings } from "../utils/array";
import {
  type ContainerAccessProjection,
  type ContainerAccessProjectionResult,
  type ContainerWriterProjectionContext,
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjection,
  resolveContainerAccessProjectionBatch,
} from "./containers/writerProjection";
import { toManifestBundleResponse } from "./containers/writerProjection/records";
import {
  StoredDocumentManifestError,
  verifyStoredDocumentManifest,
} from "./documents/storedDocumentManifestVerification";

export class KeyingReadAccessError extends Error {
  constructor(
    message: string,
    readonly status: 403 | 404 | 409,
  ) {
    super(message);
    this.name = "KeyingReadAccessError";
  }
}

interface DocumentReadAccess {
  readonly currentAccessEpoch: number;
  readonly currentAccessStateHash: string;
  readonly documentId: string;
  readonly linkedContainerIds: string[];
  readonly referencedPrincipals: ReferencedPrincipalStateResponse[];
}

type ReadableContainerAccessResult =
  | {
      readonly status: "fulfilled";
      readonly value: ContainerAccessProjection;
    }
  | {
      readonly reason: KeyingReadAccessError;
      readonly status: "rejected";
    };

function toKeyingReadAccessError(
  error: ContainerWriterProjectionError,
): KeyingReadAccessError {
  return new KeyingReadAccessError(error.message, error.status);
}

function referencedPrincipalKey(
  reference: ReferencedPrincipalStateResponse,
): string {
  return [
    reference.principalType,
    reference.principalId,
    reference.version,
    reference.keyEpoch,
    reference.stateHash,
    reference.keyFingerprint,
  ].join(":");
}

function toReferencedPrincipalStateResponse(
  reference: ReferencedPrincipalHead,
): ReferencedPrincipalStateResponse {
  return {
    principalType: reference.principalType,
    principalId: reference.principalId,
    version: reference.version,
    keyEpoch: reference.keyEpoch,
    stateHash: reference.stateHash,
    keyFingerprint: reference.keyFingerprint,
  };
}

function principalPolicyToReferencedPrincipalStateResponse(
  policy: PrincipalPolicyAuthorization,
): ReferencedPrincipalStateResponse {
  return {
    principalType: policy.principalType,
    principalId: policy.principalId,
    version: policy.version,
    keyEpoch: policy.keyEpoch,
    stateHash: policy.stateHash,
    keyFingerprint: policy.state.keyFingerprint,
  };
}

export function collectReferencedPrincipalsFromContainerAccess(
  accessPaths: readonly ContainerAccessProjection[],
): ReferencedPrincipalStateResponse[] {
  const referencedPrincipalsByKey = new Map<
    string,
    ReferencedPrincipalStateResponse
  >();

  for (const accessPath of accessPaths) {
    for (const policy of accessPath.principalPolicies) {
      const principal =
        principalPolicyToReferencedPrincipalStateResponse(policy);
      referencedPrincipalsByKey.set(
        referencedPrincipalKey(principal),
        principal,
      );
    }

    if (accessPath.principalPolicies.length > 0) {
      continue;
    }

    for (const manifest of accessPath.verifiedPath) {
      for (const reference of manifest.state.referencedPrincipalHeads) {
        const principal = toReferencedPrincipalStateResponse(reference);
        referencedPrincipalsByKey.set(
          referencedPrincipalKey(principal),
          principal,
        );
      }
    }
  }

  return Array.from(referencedPrincipalsByKey.values()).sort((left, right) =>
    compareCanonicalStrings(
      referencedPrincipalKey(left),
      referencedPrincipalKey(right),
    ),
  );
}

async function loadCurrentDocumentLinkSet(input: {
  readonly context: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly executor: DatabaseSession;
}): Promise<{
  readonly manifestHash: string;
  readonly state: DocumentLinkSetManifestState;
}> {
  const head = await getCurrentAccessManifestHead(
    "document",
    input.documentId,
    input.executor,
  );
  if (!head) {
    throw new KeyingReadAccessError("Document not found", 404);
  }

  const bundle = await getAccessManifestBundle(
    head.manifestHash,
    input.executor,
  );
  if (bundle?.manifest.objectKind !== "document") {
    throw new KeyingReadAccessError("Document manifest bundle missing", 409);
  }
  input.context.verificationMarkers.seed(bundle);

  try {
    const verified = await verifyStoredDocumentManifest({
      bundle: toManifestBundleResponse(bundle),
      containerContext: input.context,
    });
    return { manifestHash: verified.manifestHash, state: verified.state };
  } catch (error) {
    if (error instanceof StoredDocumentManifestError) {
      throw new KeyingReadAccessError(error.message, 409);
    }
    throw error;
  }
}

export async function resolveReadableContainerAccess(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<ContainerAccessProjection> {
  try {
    return await resolveContainerAccessProjection({
      containerId: input.containerId,
      executor: input.executor,
      minimumAccessLevel: "read",
      userId: input.userId,
      ...(input.context ? { context: input.context } : {}),
    });
  } catch (error) {
    if (error instanceof ContainerWriterProjectionError) {
      throw toKeyingReadAccessError(error);
    }
    throw error;
  }
}

function toReadableContainerAccessResult(
  result: ContainerAccessProjectionResult,
): ReadableContainerAccessResult {
  if (result.status === "fulfilled") {
    return result;
  }

  return {
    reason: toKeyingReadAccessError(result.reason),
    status: "rejected",
  };
}

export async function resolveReadableContainerAccessBatch(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly containerIds: readonly string[];
  /** Policies this request already verified, reused instead of reloaded. */
  readonly evidence?: readonly PrincipalPolicyAuthorization[];
  readonly executor: DatabaseSession;
  readonly minimumAccessLevel?: "read" | "write";
  readonly userId: string;
}): Promise<Map<string, ReadableContainerAccessResult>> {
  const results = await resolveContainerAccessProjectionBatch({
    containerIds: input.containerIds,
    executor: input.executor,
    minimumAccessLevel: input.minimumAccessLevel ?? "read",
    userId: input.userId,
    ...(input.context ? { context: input.context } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
  });

  return new Map(
    Array.from(results, ([containerId, result]) => [
      containerId,
      toReadableContainerAccessResult(result),
    ]),
  );
}

export async function resolveReadableDocumentAccess(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly minimumAccessLevel?: "read" | "write";
  readonly userId: string;
}): Promise<DocumentReadAccess> {
  const context =
    input.context ?? createContainerWriterProjectionContext(input.executor);
  const linkSet = await loadCurrentDocumentLinkSet({ ...input, context });
  if (linkSet.state.documentId !== input.documentId) {
    throw new KeyingReadAccessError("Document manifest mismatch", 409);
  }

  // One batch resolves every linked container; reading its results in link
  // order keeps the first refusal other than 403 the one that is raised.
  const accessResults = await resolveReadableContainerAccessBatch({
    containerIds: linkSet.state.linkedContainerIds,
    context,
    executor: input.executor,
    minimumAccessLevel: input.minimumAccessLevel ?? "read",
    userId: input.userId,
  });
  const accessPaths: ContainerAccessProjection[] = [];
  for (const containerId of linkSet.state.linkedContainerIds) {
    const result = accessResults.get(containerId);
    if (!result) {
      throw new Error("Readable container access batch omitted a container");
    }
    if (result.status === "fulfilled") {
      accessPaths.push(result.value);
      continue;
    }
    if (result.reason.status !== 403) {
      throw result.reason;
    }
  }

  if (accessPaths.length === 0) {
    throw new KeyingReadAccessError("Forbidden", 403);
  }

  return {
    currentAccessEpoch: linkSet.state.epoch,
    currentAccessStateHash: linkSet.manifestHash,
    documentId: input.documentId,
    linkedContainerIds: [...linkSet.state.linkedContainerIds],
    referencedPrincipals:
      collectReferencedPrincipalsFromContainerAccess(accessPaths),
  };
}

export function resolveWritableDocumentAccess(input: {
  readonly context?: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<DocumentReadAccess> {
  return resolveReadableDocumentAccess({
    ...input,
    minimumAccessLevel: "write",
  });
}

/**
 * SQL predicate identifying detached `attachment_bindings` rows that hold
 * complete client-verifiable recovery material (signed binding event, signed
 * write header, and a wrap target for this binding on the blob's latest
 * content-key epoch). Shared across the recoverable list, download, and bytes
 * routes so pagination never truncates behind unrecoverable rows and download
 * scope matches list scope.
 */
export function recoverableAttachmentBindingHasMaterialSql(
  executor: DatabaseSession,
) {
  const hasStoredBindingEvent = exists(
    executor
      .select({ one: sql`1` })
      .from(accessEvents)
      .where(
        eq(accessEvents.eventHash, attachmentBindings.attachmentEventHash),
      ),
  );
  const hasStoredWriteHeader = exists(
    executor
      .select({ one: sql`1` })
      .from(blobContentWriteHeaders)
      .where(eq(blobContentWriteHeaders.recordId, attachmentBindings.blobId)),
  );
  const hasLatestEpochBindingTarget = sql`EXISTS (
    SELECT 1
    FROM "blob_content_key_epochs" AS bcke
    INNER JOIN "blob_content_key_targets" AS bckt
      ON bckt."blob_content_key_epoch_id" = bcke."id"
      AND bckt."bundle_target_hash" = bcke."target_hash"
    WHERE bcke."id" = (
      SELECT latest."id"
      FROM "blob_content_key_epochs" AS latest
      WHERE latest."blob_id" = ${attachmentBindings.blobId}
      ORDER BY latest."content_key_epoch" DESC
      LIMIT 1
    )
      AND bckt."binding_id" = ${attachmentBindings.id}
      AND bckt."document_id" = ${attachmentBindings.documentId}
  )`;
  return and(
    isNotNull(attachmentBindings.detachedAt),
    isNotNull(attachmentBindings.attachmentEventHash),
    isNotNull(attachmentBindings.documentManifestHash),
    hasStoredBindingEvent,
    hasStoredWriteHeader,
    hasLatestEpochBindingTarget,
  );
}

/**
 * Resolves write access on `documentId` first, then verifies that `blobId`
 * has a detached attachment binding on that document whose `blobs` row still
 * survives and still holds complete recovery material (including a target on
 * the blob's latest content-key epoch).
 */
export async function resolveRecoverableDocumentBlobAccess(input: {
  readonly blobId: string;
  readonly documentId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<ReadableBlobRow> {
  await resolveWritableDocumentAccess({
    documentId: input.documentId,
    executor: input.executor,
    userId: input.userId,
  });

  const [row] = await input.executor
    .select({
      blobId: blobs.id,
      byteLength: blobs.byteLength,
      sha256: blobs.sha256,
      storageKey: blobs.storageKey,
    })
    .from(attachmentBindings)
    .innerJoin(blobs, eq(blobs.id, attachmentBindings.blobId))
    .where(
      and(
        eq(attachmentBindings.documentId, input.documentId),
        eq(attachmentBindings.blobId, input.blobId),
        recoverableAttachmentBindingHasMaterialSql(input.executor),
      ),
    )
    .limit(1);

  if (!row) {
    throw new KeyingReadAccessError("Blob not found", 404);
  }

  return row;
}

/** The blob row each binding names, read with the bindings in one query. */
export interface ReadableBlobRow {
  readonly blobId: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly storageKey: string;
}

async function listActiveBlobBindings(input: {
  readonly blobId: string;
  readonly executor: DatabaseSession;
}): Promise<{
  readonly blob: ReadableBlobRow | null;
  readonly documentIds: string[];
}> {
  const rows = await input.executor
    .select({
      documentId: attachmentBindings.documentId,
      blob: {
        blobId: blobs.id,
        byteLength: blobs.byteLength,
        sha256: blobs.sha256,
        storageKey: blobs.storageKey,
      },
    })
    .from(attachmentBindings)
    .leftJoin(blobs, eq(blobs.id, attachmentBindings.blobId))
    .where(
      and(
        eq(attachmentBindings.blobId, input.blobId),
        isNull(attachmentBindings.detachedAt),
      ),
    );

  return {
    blob: rows[0]?.blob ?? null,
    documentIds: uniqueSortedStrings(rows.map((row) => row.documentId)),
  };
}

/**
 * Resolves read access through the blob's active bindings and returns the blob
 * row loaded with them, or null when no blob row exists.
 */
/** A forbidden or missing binding document lets the next one decide. */
function skippedDocumentStatus(error: unknown): 403 | 404 | null {
  if (!(error instanceof KeyingReadAccessError)) return null;
  if (error.status === 403 || error.status === 404) return error.status;
  return null;
}

export async function resolveReadableBlobAccess(input: {
  readonly blobId: string;
  readonly executor: DatabaseSession;
  readonly userId: string;
}): Promise<ReadableBlobRow | null> {
  const { blob, documentIds } = await listActiveBlobBindings(input);
  if (documentIds.length === 0) {
    throw new KeyingReadAccessError("Blob not found", 404);
  }

  const context = createContainerWriterProjectionContext(input.executor);
  let hasForbiddenDocument = false;

  for (const documentId of documentIds) {
    try {
      await resolveReadableDocumentAccess({
        context,
        documentId,
        executor: input.executor,
        userId: input.userId,
      });
      return blob;
    } catch (error) {
      const skipped = skippedDocumentStatus(error);
      if (skipped === null) throw error;
      if (skipped === 403) hasForbiddenDocument = true;
    }
  }

  throw new KeyingReadAccessError(
    hasForbiddenDocument ? "Forbidden" : "Blob not found",
    hasForbiddenDocument ? 403 : 404,
  );
}
