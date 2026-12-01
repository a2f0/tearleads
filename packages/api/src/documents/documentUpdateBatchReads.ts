import {
  type DatabaseSession,
  gatherWithExecutor,
} from "@tearleads/api-shared/postgres";
import {
  documents,
  documentUpdateSpans,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES } from "@tearleads/validators/util";
import { and, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { uniqueSortedStrings } from "../utils/array";
import { textExpression } from "../utils/postgresSql";
import {
  listDocumentUpdateResponseByteFloors,
  prefixWithinResponseByteFloors,
} from "./documentUpdateByteFloors";
import {
  DocumentUpdatePayloadMissingError,
  loadDocumentUpdatePageRows,
  selectLoadedPageUpdatesWithinBytes,
} from "./documentUpdatePageRows";
import {
  assertValidClientFrontier,
  type DocumentUpdateCursorPosition,
  DocumentUpdateReadError,
  listMissingDocumentUpdateCandidates,
  type MissingDocumentUpdatePage,
} from "./documentUpdateStore";

const upperBoundRowSchema = z.object({
  documentId: z.string(),
  id: z.string().nullable(),
  sequence: z.coerce.number().int().positive().nullable(),
  updateCount: z.coerce.number().int().nonnegative().nullable(),
});

const batchCandidateRowSchema = z.object({
  documentId: z.string(),
  id: z.string(),
  sequence: z.coerce.number().int().positive(),
});

export interface BatchMissingUpdatePageInput {
  readonly afterSequence: number;
  readonly documentId: string;
  readonly localVersionVector: string | null;
  readonly maxSerializedBytes: number;
  readonly maxUpdates: number;
  readonly upperBoundSequence: number;
}

export type BatchMissingUpdatePageResult =
  | { readonly status: "deferred" }
  | { readonly status: "fulfilled"; readonly value: MissingDocumentUpdatePage }
  | {
      readonly status: "rejected";
      readonly reason:
        | DocumentUpdateReadError
        | DocumentUpdatePayloadMissingError;
    };

interface CandidateRef {
  readonly id: string;
  readonly sequence: number;
}

/** Freeze upper-bound id, sequence, and `documents.update_count` for multiple documents in one query. */
export async function readDocumentUpdateUpperBounds(
  executor: DatabaseSession,
  documentIds: readonly string[],
): Promise<Map<string, DocumentUpdateCursorPosition | null>> {
  const uniqueIds = uniqueSortedStrings(documentIds);
  if (uniqueIds.length === 0) return new Map();
  const docIdsJson = JSON.stringify(uniqueIds);
  const result = await executor.execute(sql`
    select
      ${textExpression(sql`d.id`)} as "documentId",
      ${textExpression(sql`latest.id`)} as "id",
      latest.sequence as "sequence",
      d.update_count as "updateCount"
    from jsonb_array_elements_text(${docIdsJson}::jsonb) as req(doc_id)
    join ${documents} d on d.id = req.doc_id::uuid
    left join lateral (
      select u.id, u.sequence
      from ${documentUpdates} u
      where u.document_id = d.id
      order by u.sequence desc
      limit 1
    ) latest on true
  `);
  const bounds = new Map<string, DocumentUpdateCursorPosition | null>(
    uniqueIds.map((id) => [id, null]),
  );
  for (const raw of result.rows) {
    const row = upperBoundRowSchema.parse(raw);
    if (row.id === null || row.sequence === null) {
      bounds.set(row.documentId, null);
      continue;
    }
    bounds.set(row.documentId, {
      id: row.id,
      sequence: row.sequence,
      ...(typeof row.updateCount === "number"
        ? { updateCount: row.updateCount }
        : {}),
    });
  }
  return bounds;
}

/** Documents in `documentIds` that have at least one baseline segment (`document_updates_baseline_idx`). */
export async function listDocumentsWithStoredBaselines(
  executor: DatabaseSession,
  documentIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = uniqueSortedStrings(documentIds);
  if (uniqueIds.length === 0) return new Set();
  const rows = await executor
    .select({ documentId: documentUpdates.documentId })
    .from(documentUpdates)
    .where(
      and(
        inArray(documentUpdates.documentId, uniqueIds),
        isNotNull(documentUpdates.baselineId),
      ),
    )
    .groupBy(documentUpdates.documentId);
  return new Set(rows.map((row) => row.documentId));
}

export async function readProcessedThroughSequences(
  executor: DatabaseSession,
  items: ReadonlyArray<{
    readonly documentId: string;
    readonly processedThroughUpdateId: string | undefined;
  }>,
): Promise<Map<string, number>> {
  const withCursor = items.filter(
    (item): item is { documentId: string; processedThroughUpdateId: string } =>
      item.processedThroughUpdateId !== undefined,
  );
  if (withCursor.length === 0) return new Map();
  const rows = await executor
    .select({
      documentId: documentUpdates.documentId,
      id: documentUpdates.id,
      sequence: documentUpdates.sequence,
    })
    .from(documentUpdates)
    .where(
      inArray(
        documentUpdates.id,
        uniqueSortedStrings(
          withCursor.map((item) => item.processedThroughUpdateId),
        ),
      ),
    );
  const byDocAndId = new Map(
    rows.map((row) => [`${row.documentId}:${row.id}`, row.sequence]),
  );
  return new Map(
    withCursor.map((item) => [
      item.documentId,
      byDocAndId.get(`${item.documentId}:${item.processedThroughUpdateId}`) ??
        0,
    ]),
  );
}

async function listNullFrontierCandidatesBatch(
  executor: DatabaseSession,
  items: readonly BatchMissingUpdatePageInput[],
): Promise<Map<string, CandidateRef[]>> {
  const byDocId = new Map<string, CandidateRef[]>(
    items.map((item) => [item.documentId, []]),
  );
  if (items.length === 0) return byDocId;
  const requestsJson = JSON.stringify(
    items.map((item) => ({
      after_seq: item.afterSequence,
      doc_id: item.documentId,
      lim: item.maxUpdates + 1,
      upper_seq: item.upperBoundSequence,
    })),
  );
  const result = await executor.execute(sql`
    select
      ${textExpression(sql`req.doc_id`)} as "documentId",
      ${textExpression(sql`cand.id`)} as "id",
      cand.sequence as "sequence"
    from jsonb_to_recordset(${requestsJson}::jsonb)
      as req(doc_id uuid, after_seq integer, upper_seq integer, lim integer)
    cross join lateral (
      select u.id, u.sequence
      from ${documentUpdates} u
      where u.document_id = req.doc_id
        and u.sequence > req.after_seq
        and u.sequence <= req.upper_seq
        and (
          (
            u.partial_start_version_vector <> u.partial_end_version_vector
            and not exists (
              select 1
              from ${documentUpdateSpans} s
              where s.document_id = req.doc_id
                and s.update_id = u.id
            )
          )
          or exists (
            select 1
            from ${documentUpdateSpans} s
            where s.document_id = req.doc_id
              and s.update_id = u.id
              and s.end_counter > 0
          )
        )
      order by u.sequence asc
      limit req.lim
    ) cand
    order by req.doc_id, cand.sequence asc
  `);
  for (const raw of result.rows) {
    const row = batchCandidateRowSchema.parse(raw);
    byDocId.get(row.documentId)?.push({ id: row.id, sequence: row.sequence });
  }
  return byDocId;
}

function sumCandidateFloorBytes(
  loadable: readonly CandidateRef[],
  floors: ReadonlyMap<string, number>,
): number {
  let bytes = 2; // JSON array brackets.
  for (const [index, cand] of loadable.entries()) {
    bytes += (floors.get(cand.id) ?? 0) + (index === 0 ? 0 : 1);
  }
  return bytes;
}

function partitionActiveUpdatePageItems(
  items: readonly BatchMissingUpdatePageInput[],
  results: Map<string, BatchMissingUpdatePageResult>,
): BatchMissingUpdatePageInput[] {
  const active: BatchMissingUpdatePageInput[] = [];
  for (const item of items) {
    try {
      assertValidClientFrontier(item.localVersionVector);
    } catch (error) {
      if (!(error instanceof DocumentUpdateReadError)) throw error;
      results.set(item.documentId, { reason: error, status: "rejected" });
      continue;
    }
    if (item.afterSequence >= item.upperBoundSequence) {
      results.set(item.documentId, {
        status: "fulfilled",
        value: {
          hasMore: false,
          lastUpdateId: null,
          lastSequence: item.afterSequence,
          updates: [],
          writeHeaders: new Map(),
        },
      });
      continue;
    }
    active.push(item);
  }
  return active;
}

async function loadCandidatesForActiveItems(
  executor: DatabaseSession,
  active: readonly BatchMissingUpdatePageInput[],
): Promise<Map<string, CandidateRef[]>> {
  const nullFrontier = active.filter((i) => i.localVersionVector === null);
  const withFrontier = active.filter((i) => i.localVersionVector !== null);
  const candidatesByDocId = await listNullFrontierCandidatesBatch(
    executor,
    nullFrontier,
  );
  const frontierResults = await gatherWithExecutor(
    executor,
    withFrontier,
    async (item) => ({
      candidates: await listMissingDocumentUpdateCandidates(executor, {
        afterSequence: item.afterSequence,
        documentId: item.documentId,
        limit: item.maxUpdates + 1,
        localVersionVector: item.localVersionVector,
        upperBoundSequence: item.upperBoundSequence,
      }),
      documentId: item.documentId,
    }),
  );
  for (const res of frontierResults) {
    candidatesByDocId.set(res.documentId, res.candidates);
  }
  return candidatesByDocId;
}

async function loadPageRowsByUpdateId(
  executor: DatabaseSession,
  active: readonly BatchMissingUpdatePageInput[],
  loadableByDocId: Map<string, CandidateRef[]>,
  allLoadableIds: readonly string[],
  results: Map<string, BatchMissingUpdatePageResult>,
): Promise<
  Map<string, Awaited<ReturnType<typeof loadDocumentUpdatePageRows>>[number]>
> {
  const rowsById = new Map<
    string,
    Awaited<ReturnType<typeof loadDocumentUpdatePageRows>>[number]
  >();
  try {
    for (const row of await loadDocumentUpdatePageRows(
      executor,
      allLoadableIds,
    )) {
      rowsById.set(row.update.id, row);
    }
    return rowsById;
  } catch (error) {
    if (!(error instanceof DocumentUpdatePayloadMissingError)) throw error;
  }
  for (const item of active) {
    const loadable = loadableByDocId.get(item.documentId);
    if (!loadable) continue;
    try {
      for (const row of await loadDocumentUpdatePageRows(
        executor,
        loadable.map((c) => c.id),
      )) {
        rowsById.set(row.update.id, row);
      }
    } catch (docError) {
      if (!(docError instanceof DocumentUpdatePayloadMissingError)) {
        throw docError;
      }
      loadableByDocId.delete(item.documentId);
      results.set(item.documentId, { reason: docError, status: "rejected" });
    }
  }
  return rowsById;
}

function selectItemLoadableWithinBudget(input: {
  readonly admittedAnyCandidate: boolean;
  readonly cands: readonly CandidateRef[];
  readonly floors: ReadonlyMap<string, number>;
  readonly itemMaxBytes: number;
  readonly remainingBatchBytes: number;
}):
  | { readonly kind: "deferred" }
  | { readonly kind: "loadable"; readonly loadable: CandidateRef[] }
  | { readonly kind: "missing-floor" } {
  const first = input.cands[0];
  if (!first) return { kind: "loadable", loadable: [] };
  const firstFloor = input.floors.get(first.id);
  if (firstFloor === undefined) return { kind: "missing-floor" };
  if (
    input.admittedAnyCandidate &&
    2 + firstFloor > input.remainingBatchBytes
  ) {
    return { kind: "deferred" };
  }
  const cap = input.admittedAnyCandidate
    ? Math.min(input.itemMaxBytes, Math.max(0, input.remainingBatchBytes))
    : input.itemMaxBytes;
  const loadable = prefixWithinResponseByteFloors(
    input.cands,
    input.floors,
    cap,
  );
  return loadable ? { kind: "loadable", loadable } : { kind: "missing-floor" };
}

function selectLoadableCandidatesByDocId(
  active: readonly BatchMissingUpdatePageInput[],
  pageCandidatesByDocId: ReadonlyMap<string, CandidateRef[]>,
  floors: ReadonlyMap<string, number>,
  maxBatchUpdateBytes: number,
  results: Map<string, BatchMissingUpdatePageResult>,
): Map<string, CandidateRef[]> {
  const loadableByDocId = new Map<string, CandidateRef[]>();
  let remainingBatchBytes = maxBatchUpdateBytes;
  let admittedAnyCandidate = false;
  for (const item of active) {
    const decision = selectItemLoadableWithinBudget({
      admittedAnyCandidate,
      cands: pageCandidatesByDocId.get(item.documentId) ?? [],
      floors,
      itemMaxBytes: item.maxSerializedBytes,
      remainingBatchBytes,
    });
    if (decision.kind === "deferred") {
      results.set(item.documentId, { status: "deferred" });
      continue;
    }
    if (decision.kind === "missing-floor") {
      results.set(item.documentId, {
        reason: new DocumentUpdateReadError(
          "Document update changed while loading page; retry",
          409,
        ),
        status: "rejected",
      });
      continue;
    }
    if (decision.loadable.length > 0) {
      admittedAnyCandidate = true;
      remainingBatchBytes -= sumCandidateFloorBytes(decision.loadable, floors);
    }
    loadableByDocId.set(item.documentId, decision.loadable);
  }
  return loadableByDocId;
}

/**
 * Loads missing update pages across a batch of documents, combining null-frontier
 * candidate discovery, response byte-floor sizing, and update/header row fetches
 * under one shared batch byte budget (`maxBatchUpdateBytes`).
 */
export async function listMissingDocumentUpdatePagesBatch(
  executor: DatabaseSession,
  items: readonly BatchMissingUpdatePageInput[],
  maxBatchUpdateBytes = MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
): Promise<Map<string, BatchMissingUpdatePageResult>> {
  const results = new Map<string, BatchMissingUpdatePageResult>();
  const active = partitionActiveUpdatePageItems(items, results);
  if (active.length === 0) return results;

  const candidatesByDocId = await loadCandidatesForActiveItems(
    executor,
    active,
  );
  const pageCandidatesByDocId = new Map(
    active.map((item) => [
      item.documentId,
      (candidatesByDocId.get(item.documentId) ?? []).slice(0, item.maxUpdates),
    ]),
  );
  const floors = await listDocumentUpdateResponseByteFloors(
    executor,
    [...pageCandidatesByDocId.values()].flatMap((cands) =>
      cands.map((c) => c.id),
    ),
  );
  const loadableByDocId = selectLoadableCandidatesByDocId(
    active,
    pageCandidatesByDocId,
    floors,
    maxBatchUpdateBytes,
    results,
  );
  const rowsById = await loadPageRowsByUpdateId(
    executor,
    active,
    loadableByDocId,
    [...loadableByDocId.values()].flatMap((cands) => cands.map((c) => c.id)),
    results,
  );
  for (const item of active) {
    const loadable = loadableByDocId.get(item.documentId);
    if (!loadable) continue;
    try {
      results.set(item.documentId, {
        status: "fulfilled",
        value: selectLoadedPageUpdatesWithinBytes({
          afterSequence: item.afterSequence,
          candidates: candidatesByDocId.get(item.documentId) ?? [],
          createConflictError: (message) =>
            new DocumentUpdateReadError(message, 409),
          loadable,
          maxSerializedBytes: item.maxSerializedBytes,
          rowsById,
        }),
      });
    } catch (error) {
      if (!(error instanceof DocumentUpdateReadError)) throw error;
      results.set(item.documentId, { reason: error, status: "rejected" });
    }
  }
  return results;
}
