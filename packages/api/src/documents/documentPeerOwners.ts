import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documentPeerOwners,
  documentUpdateSpans,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import {
  type CommittedDocumentPeer,
  type DocumentPeerDependency,
  type DocumentPeerOwner,
  type DocumentPeerRefusal,
  type DocumentPeerSpan,
  judgeDocumentPeerSpans,
} from "@tearleads/crypto/documentPeerSpans";
import {
  decodeVersionVector,
  encodeVersionVectorCounters,
  listVersionVectorSpans,
} from "@tearleads/loro";
import { and, type Column, eq, max, type SQL, sql } from "drizzle-orm";
import { chunkDocumentPeerRows } from "./documentPeerRowChunks";

interface DocumentUpdatePeerSource {
  readonly dependencyVersionVector: string;
  readonly partialEndVersionVector: string;
  readonly partialStartVersionVector: string;
}

/** Verified signer identity for document peer-ownership checks. */
export interface DocumentPeerWriterIdentity {
  readonly writerDeviceName: string;
  readonly writerKeyFingerprint: string;
  readonly writerUserId: string;
}

/** The ops an update's signed dependency vector names, zero counters aside. */
function listDocumentPeerDependencies(
  dependencyVersionVector: string,
): DocumentPeerDependency[] {
  return [...decodeVersionVector(dependencyVersionVector).toJSON()]
    .filter(([, endCounter]) => endCounter > 0)
    .map(([peerId, endCounter]) => ({ endCounter, peerId }));
}

/**
 * `column` is one of `peerIdsJson`, bound as one parameter: a request names
 * as many peers as its byte ceiling admits, and Postgres binds at most 65,535
 * parameters to a statement.
 */
function isNamedPeer(column: Column, peerIdsJson: string): SQL {
  return sql`${column} in (select jsonb_array_elements_text(${peerIdsJson}::jsonb))`;
}

/**
 * One statement: each named peer's committed frontier from its spans and its
 * canonical owner triple, as separate rows so a peer with spans but no owner
 * row (or the reverse) still reads correctly. Never depend on UNION order.
 */
async function readCommittedDocumentPeers(
  executor: DatabaseSession,
  documentId: string,
  peerIds: readonly string[],
): Promise<Map<string, CommittedDocumentPeer>> {
  const peerIdsJson = JSON.stringify(peerIds);
  const rows = await executor
    .select({
      committedEndCounter: max(documentUpdateSpans.endCounter),
      ownerDeviceId: sql<string | null>`null`,
      ownerKeyFingerprint: sql<string | null>`null`,
      ownerUserId: sql<string | null>`null`,
      peerId: documentUpdateSpans.peerId,
    })
    .from(documentUpdateSpans)
    .where(
      and(
        eq(documentUpdateSpans.documentId, documentId),
        isNamedPeer(documentUpdateSpans.peerId, peerIdsJson),
      ),
    )
    .groupBy(documentUpdateSpans.peerId)
    .unionAll(
      executor
        .select({
          committedEndCounter: sql<number | null>`null`,
          ownerDeviceId: sql<
            string | null
          >`${documentPeerOwners.ownerDeviceId}`,
          ownerKeyFingerprint: sql<
            string | null
          >`${documentPeerOwners.ownerKeyFingerprint}`,
          ownerUserId: sql<string | null>`${documentPeerOwners.ownerUserId}`,
          peerId: documentPeerOwners.peerId,
        })
        .from(documentPeerOwners)
        .where(
          and(
            eq(documentPeerOwners.documentId, documentId),
            isNamedPeer(documentPeerOwners.peerId, peerIdsJson),
          ),
        ),
    );
  const peers = new Map<string, CommittedDocumentPeer>();
  for (const row of rows) {
    const known = peers.get(row.peerId);
    const owner: DocumentPeerOwner | null =
      row.ownerUserId !== null
        ? {
            deviceId: row.ownerDeviceId ?? "",
            keyFingerprint: row.ownerKeyFingerprint ?? "",
            userId: row.ownerUserId,
          }
        : (known?.owner ?? null);
    peers.set(row.peerId, {
      committedEndCounter:
        row.committedEndCounter ?? known?.committedEndCounter ?? 0,
      owner,
    });
  }
  return peers;
}

/**
 * Aggregates the server's committed per-peer frontier for `documentId` from
 * `document_update_spans` in one O(peers) query and encodes it as a canonical
 * base64 Loro version vector.
 */
export async function readDocumentCommittedVersionVector(
  executor: DatabaseSession,
  documentId: string,
): Promise<string> {
  const rows = await executor
    .select({
      committedEndCounter: max(documentUpdateSpans.endCounter),
      peerId: documentUpdateSpans.peerId,
    })
    .from(documentUpdateSpans)
    .where(eq(documentUpdateSpans.documentId, documentId))
    .groupBy(documentUpdateSpans.peerId);
  const counters: Record<string, number> = {};
  for (const row of rows) {
    if (row.committedEndCounter !== null && row.committedEndCounter > 0) {
      counters[row.peerId] = row.committedEndCounter;
    }
  }
  return encodeVersionVectorCounters(counters);
}

/**
 * Whether a write of `spans` by `writer` would extend, past its committed
 * frontier, a peer owned by another user, sibling device, or signing key: the
 * ownership refusal of `judgeDocumentPeerSpans` in `tearleads-core`. Reads
 * only the named peers. A caller that does not hold the document head lock
 * learns what held when it asked, not what will hold at its commit.
 */
export async function extendsPeerOwnedByOthers(
  executor: DatabaseSession,
  input: DocumentPeerWriterIdentity & {
    readonly documentId: string;
    readonly spans: readonly DocumentPeerSpan[];
  },
): Promise<boolean> {
  if (input.spans.length === 0) return false;
  const verdict = judgeDocumentPeerSpans({
    committedPeers: await readCommittedDocumentPeers(
      executor,
      input.documentId,
      [...new Set(input.spans.map((span) => span.peerId))],
    ),
    updates: [{ dependencies: [], spans: input.spans }],
    writerDeviceName: input.writerDeviceName,
    writerKeyFingerprint: input.writerKeyFingerprint,
    writerUserId: input.writerUserId,
  });
  return verdict.kind === "peer_owned";
}

/**
 * Claims every unowned peer a write extends for its writer's signing device,
 * unless the write extends a peer owned by another user, sibling device, or
 * signing key, or depends on an op nobody committed: then it claims nothing
 * and returns the refusal, and the caller refuses the whole request. Pass only
 * the request's newly verified updates, in request order. The caller holds the
 * document head lock from this read through the insert of the updates' spans,
 * so no other write moves a frontier or an owner in between. A newly inserted
 * document has nothing committed, so its create seed skips the read.
 */
export async function claimDocumentPeers(
  executor: DatabaseSession,
  input: DocumentPeerWriterIdentity & {
    readonly claimAsUserRecovery?: boolean;
    readonly documentId: string;
    readonly documentInsertedInTransaction: boolean;
    readonly updates: readonly DocumentUpdatePeerSource[];
  },
): Promise<DocumentPeerRefusal | null> {
  const updates = input.updates.map((update) => ({
    dependencies: listDocumentPeerDependencies(update.dependencyVersionVector),
    spans: listVersionVectorSpans({
      partialEndVersionVector: update.partialEndVersionVector,
      partialStartVersionVector: update.partialStartVersionVector,
    }),
  }));
  const peerIds = [
    ...new Set(
      updates.flatMap((update) => [
        ...update.dependencies.map((dependency) => dependency.peerId),
        ...update.spans.map((span) => span.peerId),
      ]),
    ),
  ].sort(compareCanonicalStrings);
  if (peerIds.length === 0) return null;

  const committedPeers = input.documentInsertedInTransaction
    ? new Map<string, CommittedDocumentPeer>()
    : await readCommittedDocumentPeers(executor, input.documentId, peerIds);
  const verdict = judgeDocumentPeerSpans({
    claimAsUserRecovery: input.claimAsUserRecovery ?? false,
    committedPeers,
    updates,
    writerDeviceName: input.writerDeviceName,
    writerKeyFingerprint: input.writerKeyFingerprint,
    writerUserId: input.writerUserId,
  });
  if (verdict.kind !== "accepted") return verdict;
  if (verdict.claimedPeerIds.length === 0) return null;

  // No conflict clause: under the lock no other writer can have claimed one of
  // these peers since the read (nor before a create's seed), and if one did,
  // the primary key fails the request instead of letting its spans extend
  // that writer's peer. A write may claim more peers than one statement can
  // bind, so the rows go in chunks within the caller's transaction.
  const ownerRows = verdict.claimedPeerIds.map((peerId) => ({
    documentId: input.documentId,
    ownerDeviceId: verdict.writerOwner.deviceId,
    ownerKeyFingerprint: verdict.writerOwner.keyFingerprint,
    ownerUserId: verdict.writerOwner.userId,
    peerId,
  }));
  for (const chunk of chunkDocumentPeerRows(ownerRows)) {
    await executor.insert(documentPeerOwners).values(chunk);
  }
  return null;
}
