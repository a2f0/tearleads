import { Buffer } from "node:buffer";
import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { documentUpdates } from "@tearleads/api-shared/schema";
import type { WriteHeader } from "@tearleads/crypto";
import type { DocumentOutgoingUpdate } from "@tearleads/validators/request";
import { type AnyColumn, inArray, sql } from "drizzle-orm";
import { listDocumentContentWriteHeaders } from "../../../access/read/documentContentKeyStore";
import { storeDocumentContentWriteHeader } from "../../../access/write/documentContentKeyStore";
import { claimDocumentPeers } from "../../../documents/documentPeerOwners";
import { insertDocumentUpdateSpans } from "../../../documents/documentUpdateSpans";
import { uniqueSortedStrings } from "../../../utils/array";
import { isAuthorizedPersonalReplacementOwner } from "../../billing/personalOrganizationTarget";
import { requestHeaderSigner } from "../../signerPublicKey";
import { resolveActiveTransparencyLogId } from "../../transparency/activeLog";
import {
  enqueueCommittedDocumentUpdatesContentHeads,
  readDocumentCommittedPeerFrontier,
} from "../../transparency/contentHeadLeaf";
import {
  DocumentMutationError,
  documentDependencyUncommitted,
  documentPeerOwned,
  documentUpdateIdConflict,
  documentUpdatesStoredOutOfOrder,
} from "./errors";
import {
  assertRetryUpdateMatchesAcceptedContent,
  storedDocumentUpdateMatchesOutgoingContent,
  uniqueOutgoingUpdates,
  verifyOutgoingWriteHeader,
} from "./outgoingUpdateVerification";
import type { AppendDocumentUpdatesInput } from "./types";

/**
 * Dedup, idempotent-retry matching, and insertion of a sync request's outgoing
 * updates (split from syncDocument.ts). Multi-row inserts assign sequences in
 * request order; out-of-order returns fail closed (`documentUpdatesStoredOutOfOrder`).
 */
const documentUpdateByteLength = (update: DocumentOutgoingUpdate): number =>
  Buffer.byteLength(update.encryptedData, "utf8");

const acceptedOutgoingUpdateIds = (
  updates: readonly DocumentOutgoingUpdate[],
  acceptedUpdateIds: ReadonlySet<string>,
): string[] =>
  updates.filter((u) => acceptedUpdateIds.has(u.id)).map((u) => u.id);

export function assertStoredInRequestOrder(
  updates: readonly Pick<DocumentOutgoingUpdate, "id">[],
  insertedRows: readonly { readonly id: string; readonly sequence: number }[],
): void {
  const sequenceById = new Map(
    insertedRows.map((row) => [row.id, row.sequence]),
  );
  let previous: number | null = null;
  for (const { id } of updates) {
    const sequence = sequenceById.get(id);
    if (sequence === undefined) continue;
    if (previous !== null && sequence <= previous) {
      throw documentUpdatesStoredOutOfOrder();
    }
    previous = sequence;
  }
}

async function insertNewDocumentUpdates(input: {
  readonly accessEpoch: number;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly updates: readonly DocumentOutgoingUpdate[];
}): Promise<{
  readonly createdAtById: Map<string, string>;
  readonly insertedSequenceById: Map<string, number>;
  readonly insertedUpdateIds: ReadonlySet<string>;
}> {
  if (input.updates.length === 0) {
    return {
      createdAtById: new Map(),
      insertedSequenceById: new Map(),
      insertedUpdateIds: new Set<string>(),
    };
  }

  // A concurrent request (a client retry racing its own in-flight submission,
  // or two devices flushing a shared outbox) can commit the same update id
  // between loadExistingDocumentUpdateRows and this insert. Skip those rows
  // instead of surfacing the driver's unique-violation 500; the caller
  // byte-compares every skipped id against the committed row.
  const insertedRows = await input.executor
    .insert(documentUpdates)
    .values(
      input.updates.map((update) => ({
        id: update.id,
        documentId: input.documentId,
        accessEpoch: input.accessEpoch,
        // The key its write header was verified under: the writer's root
        // key or one of their devices', whichever key opened the session.
        authorFingerprint: requestHeaderSigner(update.writeHeader).fingerprint,
        encryptedData: update.encryptedData,
        byteLength: documentUpdateByteLength(update),
        partialStartVersionVector: update.partialStartVersionVector,
        partialEndVersionVector: update.partialEndVersionVector,
        dependencyVersionVector: update.dependencyVersionVector,
        plaintextHash: update.plaintextHash,
      })),
    )
    .onConflictDoNothing({ target: documentUpdates.id })
    .returning({
      createdAt: documentUpdates.createdAt,
      id: documentUpdates.id,
      sequence: documentUpdates.sequence,
    });
  assertStoredInRequestOrder(input.updates, insertedRows);
  const insertedUpdateIds = new Set(insertedRows.map((row) => row.id));
  const createdAtById = new Map(
    insertedRows.map((row) => [row.id, row.createdAt.toISOString()]),
  );
  const insertedSequenceById = new Map(
    insertedRows.map((row) => [row.id, row.sequence]),
  );
  await insertDocumentUpdateSpans(input.executor, {
    documentId: input.documentId,
    updates: input.updates.filter((update) => insertedUpdateIds.has(update.id)),
  });

  return { createdAtById, insertedSequenceById, insertedUpdateIds };
}

function contentSha256(column: AnyColumn) {
  return sql<string>`encode(sha256(convert_to(${column}, 'UTF8')), 'hex')`;
}

/**
 * A request names ids, not sizes: loading the named rows' content would let
 * one sync pull every named update (each up to the request ceiling, from any
 * document) into the isolate before the document check below. Postgres
 * digests the content columns instead, and only the digests come back.
 */
async function loadExistingDocumentUpdateRows(input: {
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly updateIds: readonly string[];
}) {
  const existingRows = await input.executor
    .select({
      createdAt: documentUpdates.createdAt,
      dependencyVersionVectorSha256: contentSha256(
        documentUpdates.dependencyVersionVector,
      ),
      documentId: documentUpdates.documentId,
      encryptedDataSha256: contentSha256(documentUpdates.encryptedData),
      id: documentUpdates.id,
      partialEndVersionVectorSha256: contentSha256(
        documentUpdates.partialEndVersionVector,
      ),
      partialStartVersionVectorSha256: contentSha256(
        documentUpdates.partialStartVersionVector,
      ),
      plaintextHashSha256: contentSha256(documentUpdates.plaintextHash),
    })
    .from(documentUpdates)
    .where(inArray(documentUpdates.id, input.updateIds));

  for (const row of existingRows) {
    if (row.documentId !== input.documentId) {
      throw documentUpdateIdConflict();
    }
  }

  return existingRows;
}

/**
 * An update the insert skipped was committed by a concurrent request after our
 * existence read. Acknowledging it is only sound when the committed bytes are
 * OUR bytes (the race was an idempotent duplicate); anything else is a genuine
 * id collision and must surface as the coded recoverable conflict. The
 * write-header equality gate that ran first already pins this in practice —
 * identical headers bind identical payloads — so this is the belt to that
 * suspender.
 */
async function assertConcurrentlyCommittedUpdatesMatch(input: {
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly insertedUpdateIds: ReadonlySet<string>;
  readonly updates: readonly DocumentOutgoingUpdate[];
}): Promise<Map<string, string>> {
  const skippedUpdates = input.updates.filter(
    (update) => !input.insertedUpdateIds.has(update.id),
  );
  const createdAtById = new Map<string, string>();
  if (skippedUpdates.length === 0) {
    return createdAtById;
  }

  const committedRows = await loadExistingDocumentUpdateRows({
    documentId: input.documentId,
    executor: input.executor,
    updateIds: uniqueSortedStrings(skippedUpdates.map((update) => update.id)),
  });
  const committedRowsById = new Map(committedRows.map((row) => [row.id, row]));
  for (const update of skippedUpdates) {
    const committedRow = committedRowsById.get(update.id);
    if (!storedDocumentUpdateMatchesOutgoingContent(committedRow, update)) {
      throw documentUpdateIdConflict();
    }
    if (committedRow) {
      createdAtById.set(update.id, committedRow.createdAt.toISOString());
    }
  }
  return createdAtById;
}

interface AppendDocumentUpdatesResult {
  readonly acceptedOutgoingUpdateCreatedAt: Readonly<Record<string, string>>;
  readonly acceptedOutgoingUpdateIds: string[];
  readonly insertedUpdateIds: ReadonlySet<string>;
}

async function verifyAndCollectNewOutgoingUpdates(input: {
  readonly acceptedHeaderHashes: Map<
    string,
    { header: WriteHeader; headerHash: string }
  >;
  readonly acceptedUpdateIds: Set<string>;
  readonly appendInput: AppendDocumentUpdatesInput;
  readonly existingRowsById: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof loadExistingDocumentUpdateRows>>[number]
  >;
  readonly outgoingUpdates: readonly DocumentOutgoingUpdate[];
}): Promise<DocumentOutgoingUpdate[]> {
  const { appendInput } = input;
  const newUpdates: DocumentOutgoingUpdate[] = [];
  if (!appendInput.writeAuthorization) {
    throw new DocumentMutationError(
      "Document write authorization proof is required",
      400,
    );
  }

  for (const update of input.outgoingUpdates) {
    if (input.acceptedUpdateIds.has(update.id)) {
      await assertRetryUpdateMatchesAcceptedContent({
        acceptedHeader: input.acceptedHeaderHashes.get(update.id),
        documentId: appendInput.documentId,
        existingRow: input.existingRowsById.get(update.id),
        update,
      });
      continue;
    }

    if (appendInput.signingAuthority.kind !== "write") {
      throw new DocumentMutationError(
        "Document signing key is required for outgoing updates",
        403,
      );
    }
    const verifiedHeader = await verifyOutgoingWriteHeader({
      contentKeyCommitment: appendInput.contentKeyCommitment,
      documentId: appendInput.documentId,
      expectedLinkSetManifestHash:
        appendInput.request.expectedLinkSetManifestHash,
      expectedTargetHash: appendInput.request.expectedTargetHash,
      organizationId: appendInput.organizationId,
      requestContentKeyEpoch: appendInput.request.contentKeyEpoch,
      signingPublicKey: appendInput.signingAuthority.signingPublicKey,
      update,
      userId: appendInput.userId,
      writeAuthorization: appendInput.writeAuthorization,
    });
    await storeDocumentContentWriteHeader(
      {
        authorizationTargets:
          appendInput.writeAuthorization.documentKekTargets.targets,
        documentId: appendInput.documentId,
        header: verifiedHeader.header,
        headerHash: verifiedHeader.headerHash,
        updateId: update.id,
      },
      appendInput.executor,
    );

    input.acceptedUpdateIds.add(update.id);
    input.acceptedHeaderHashes.set(update.id, {
      header: verifiedHeader.header,
      headerHash: verifiedHeader.headerHash,
    });
    newUpdates.push(update);
  }

  return newUpdates;
}

function resolveConsistentPeerWriterIdentity(input: {
  readonly acceptedHeaderHashes: ReadonlyMap<
    string,
    { header: WriteHeader; headerHash: string }
  >;
  readonly newUpdates: readonly DocumentOutgoingUpdate[];
  readonly userId: string;
}): {
  readonly writerDeviceName: string;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
} | null {
  const [firstUpdate] = input.newUpdates;
  if (!firstUpdate) return null;
  const firstHeader = input.acceptedHeaderHashes.get(firstUpdate.id)?.header;
  if (!firstHeader || firstHeader.writerUserId !== input.userId) {
    throw new DocumentMutationError(
      "Document write header signer does not match authenticated user",
      403,
    );
  }
  for (const update of input.newUpdates.slice(1)) {
    const header = input.acceptedHeaderHashes.get(update.id)?.header;
    if (
      !header ||
      header.writerUserId !== input.userId ||
      header.writerKeyFingerprint !== firstHeader.writerKeyFingerprint
    ) {
      throw new DocumentMutationError(
        "Document sync updates must be signed by a single device key",
        403,
      );
    }
  }
  return {
    writerDeviceName: firstHeader.writerDeviceId,
    writerKeyFingerprint: firstHeader.writerKeyFingerprint,
    writerUserId: input.userId,
  };
}

async function claimPeersOrThrow(input: {
  readonly acceptedHeaderHashes: ReadonlyMap<
    string,
    { header: WriteHeader; headerHash: string }
  >;
  readonly appendInput: AppendDocumentUpdatesInput;
  readonly newUpdates: readonly DocumentOutgoingUpdate[];
}): Promise<void> {
  const { appendInput } = input;
  const writerIdentity = resolveConsistentPeerWriterIdentity({
    acceptedHeaderHashes: input.acceptedHeaderHashes,
    newUpdates: input.newUpdates,
    userId: appendInput.userId,
  });
  const claimAsUserRecovery = appendInput.request.recoveryRepublish === true;
  if (
    claimAsUserRecovery &&
    !(await isAuthorizedPersonalReplacementOwner(
      appendInput.executor,
      appendInput.userId,
      appendInput.organizationId,
    ))
  ) {
    throw new DocumentMutationError(
      "Recovery republish is only allowed for the owner of a billing-purge replacement organization",
      403,
    );
  }
  const refusal = writerIdentity
    ? await claimDocumentPeers(appendInput.executor, {
        claimAsUserRecovery,
        documentId: appendInput.documentId,
        documentInsertedInTransaction:
          appendInput.documentInsertedInTransaction,
        updates: input.newUpdates,
        ...writerIdentity,
      })
    : null;
  if (refusal?.kind === "peer_owned") {
    throw documentPeerOwned(refusal.peerFrontiers);
  }
  if (refusal?.kind === "dependency_uncommitted") {
    throw documentDependencyUncommitted(refusal.peerFrontiers);
  }
}

function buildAcceptedCreatedAt(
  acceptedIds: readonly string[],
  createdAtById: ReadonlyMap<string, string>,
  concurrentCreatedAt: ReadonlyMap<string, string>,
  existingRowsById: ReadonlyMap<string, { readonly createdAt: Date }>,
): Record<string, string> {
  const acceptedCreatedAt: Record<string, string> = {};
  for (const id of acceptedIds) {
    const ts =
      createdAtById.get(id) ??
      concurrentCreatedAt.get(id) ??
      existingRowsById.get(id)?.createdAt.toISOString();
    if (ts !== undefined) acceptedCreatedAt[id] = ts;
  }
  return acceptedCreatedAt;
}

export async function appendDocumentUpdates(
  input: AppendDocumentUpdatesInput,
): Promise<AppendDocumentUpdatesResult> {
  if (input.request.outgoingUpdates.length === 0) {
    return {
      acceptedOutgoingUpdateCreatedAt: {},
      acceptedOutgoingUpdateIds: [],
      insertedUpdateIds: new Set(),
    };
  }
  if (input.signingAuthority.kind !== "write") {
    throw new DocumentMutationError(
      "Document signing key is required for outgoing updates",
      403,
    );
  }
  const outgoingUpdates = uniqueOutgoingUpdates(input.request.outgoingUpdates);
  const existingRows = await loadExistingDocumentUpdateRows({
    documentId: input.documentId,
    executor: input.executor,
    updateIds: uniqueSortedStrings(outgoingUpdates.map((u) => u.id)),
  });
  const existingRowsById = new Map(existingRows.map((row) => [row.id, row]));
  const acceptedUpdateIds = new Set(existingRowsById.keys());
  const acceptedHeaderHashes = await listDocumentContentWriteHeaders(
    [...acceptedUpdateIds],
    input.executor,
  );
  const newUpdates = await verifyAndCollectNewOutgoingUpdates({
    acceptedHeaderHashes,
    acceptedUpdateIds,
    appendInput: input,
    existingRowsById,
    outgoingUpdates,
  });
  // Retried ids already committed skip ownership/dependency checks and insert;
  // the caller's document head lock spans both checks and insert.
  await claimPeersOrThrow({
    acceptedHeaderHashes,
    appendInput: input,
    newUpdates,
  });

  const shouldLogContentHeads =
    resolveActiveTransparencyLogId() !== null && newUpdates.length > 0;
  const initialFrontier =
    shouldLogContentHeads && !input.documentInsertedInTransaction
      ? await readDocumentCommittedPeerFrontier(
          input.executor,
          input.documentId,
        )
      : new Map<string, number>();

  const { createdAtById, insertedSequenceById, insertedUpdateIds } =
    await insertNewDocumentUpdates({
      accessEpoch: input.accessEpoch,
      documentId: input.documentId,
      executor: input.executor,
      updates: newUpdates,
    });
  if (shouldLogContentHeads && insertedUpdateIds.size > 0) {
    await enqueueCommittedDocumentUpdatesContentHeads(input.executor, {
      acceptedHeaderHashes,
      documentId: input.documentId,
      documentInsertedInTransaction: input.documentInsertedInTransaction,
      initialFrontier,
      insertedSequenceById,
      newUpdates,
      organizationId: input.organizationId,
    });
  }
  const concurrentCreatedAt = await assertConcurrentlyCommittedUpdatesMatch({
    documentId: input.documentId,
    executor: input.executor,
    insertedUpdateIds,
    updates: newUpdates,
  });
  const acceptedIds = acceptedOutgoingUpdateIds(
    outgoingUpdates,
    acceptedUpdateIds,
  );
  return {
    acceptedOutgoingUpdateCreatedAt: buildAcceptedCreatedAt(
      acceptedIds,
      createdAtById,
      concurrentCreatedAt,
      existingRowsById,
    ),
    acceptedOutgoingUpdateIds: acceptedIds,
    insertedUpdateIds,
  };
}
