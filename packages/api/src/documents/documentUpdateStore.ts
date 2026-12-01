import { Buffer } from "node:buffer";
import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documents,
  documentUpdateSpans,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { decodeVersionVector } from "@tearleads/loro";
import type { DocumentPeerSpan } from "@tearleads/validators/documentPeerSpans";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { textExpression, uuidValue } from "../utils/postgresSql";
import { isMinLsnSatisfied } from "./commitLsn";
import {
  listDocumentUpdateResponseByteFloors,
  prefixWithinResponseByteFloors,
} from "./documentUpdateByteFloors";
import {
  type DocumentUpdatePageWriteHeader,
  loadDocumentUpdatePageRows,
  type StoredDocumentUpdate,
} from "./documentUpdatePageRows";

interface SqlNamedColumn {
  name: string;
}

const missingDocumentUpdateCandidateSchema = z.object({
  id: z.string(),
  sequence: z
    .number()
    .refine((sequence) => Number.isSafeInteger(sequence) && sequence > 0),
});

type MissingDocumentUpdateCandidate = z.output<
  typeof missingDocumentUpdateCandidateSchema
>;

export interface MissingDocumentUpdatePage {
  readonly hasMore: boolean;
  readonly lastUpdateId: string | null;
  readonly lastSequence: number;
  readonly updates: readonly StoredDocumentUpdate[];
  readonly writeHeaders: Map<string, DocumentUpdatePageWriteHeader>;
}

export interface DocumentUpdateCursorPosition {
  readonly id: string;
  readonly sequence: number;
  readonly updateCount?: number | undefined;
}

interface ClientFrontierRow {
  counter: number;
  peerId: string;
}

export class DocumentUpdateReadError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 503,
  ) {
    super(message);
    this.name = "DocumentUpdateReadError";
  }
}

function aliasedColumn(alias: string, column: SqlNamedColumn) {
  return sql.raw(`${alias}.${column.name}`);
}

function buildClientFrontierRows(
  localVersionVector: string | null,
): ClientFrontierRow[] {
  const rows: ClientFrontierRow[] = [];
  try {
    for (const [peerId, counter] of decodeVersionVector(localVersionVector)
      .toJSON()
      .entries()) {
      rows.push({ counter, peerId: String(peerId) });
    }
  } catch {
    throw new DocumentUpdateReadError("Invalid local version vector", 400);
  }
  return rows.sort((left, right) =>
    compareCanonicalStrings(left.peerId, right.peerId),
  );
}

/** Validates `localVersionVector` syntax, throwing `DocumentUpdateReadError` (400) if malformed. */
export function assertValidClientFrontier(
  localVersionVector: string | null,
): void {
  buildClientFrontierRows(localVersionVector);
}

function serializeClientFrontierRows(
  rows: readonly ClientFrontierRow[],
): string {
  return JSON.stringify(
    rows.map((r) => ({ counter: r.counter, peer_id: r.peerId })),
  );
}

function buildClientFrontierJson(localVersionVector: string | null): string {
  return serializeClientFrontierRows(
    buildClientFrontierRows(localVersionVector),
  );
}

function buildFrontierRecordset(clientFrontierJson: string) {
  return {
    counter: sql`frontier.counter`,
    peerId: sql`frontier.peer_id`,
    recordset: sql`jsonb_to_recordset(${clientFrontierJson}::jsonb) as frontier(peer_id text, counter integer)`,
  };
}

export async function assertMinLsnSatisfied(
  executor: DatabaseSession,
  minLsn: string | undefined,
): Promise<void> {
  if (!(await isMinLsnSatisfied(executor, minLsn))) {
    throw new DocumentUpdateReadError(
      "Requested minimum commit LSN has not been reached",
      503,
    );
  }
}

/**
 * Updates the client's frontier lacks, in commit order. An update is missing
 * when the frontier lacks one of its spans. A row without spans is served
 * too, failing safe, unless it declares an empty range: the empty rotation
 * baseline of a document whose every update was void carries no operation,
 * so every frontier holds it. Counted as missing, it would be served again to
 * every pull that starts before it and keep a later baseline whose cursor
 * precedes it from redirecting a new reader.
 */
export async function listMissingDocumentUpdateCandidates(
  executor: DatabaseSession,
  input: {
    readonly afterSequence?: number | undefined;
    readonly documentId: string;
    readonly limit: number;
    readonly localVersionVector: string | null;
    readonly upperBoundSequence: number;
  },
): Promise<MissingDocumentUpdateCandidate[]> {
  const updateId = aliasedColumn("u", documentUpdates.id);
  const updateDocumentId = aliasedColumn("u", documentUpdates.documentId);
  const updateSequence = aliasedColumn("u", documentUpdates.sequence);
  const updateStart = aliasedColumn(
    "u",
    documentUpdates.partialStartVersionVector,
  );
  const updateEnd = aliasedColumn("u", documentUpdates.partialEndVersionVector);
  const spanDocumentId = aliasedColumn("s", documentUpdateSpans.documentId);
  const spanUpdateId = aliasedColumn("s", documentUpdateSpans.updateId);
  const spanPeerId = aliasedColumn("s", documentUpdateSpans.peerId);
  const spanEndCounter = aliasedColumn("s", documentUpdateSpans.endCounter);
  const clientFrontierJson = buildClientFrontierJson(input.localVersionVector);
  const frontier = buildFrontierRecordset(clientFrontierJson);
  const lowerBound =
    input.afterSequence === undefined
      ? sql``
      : sql`and ${updateSequence} > ${input.afterSequence}`;
  const upperBound = sql`and ${updateSequence} <= ${input.upperBoundSequence}`;
  const limit = sql`limit ${input.limit}`;
  const result = await executor.execute(sql`
    select
      ${updateSequence} as "sequence",
      ${textExpression(updateId)} as "id"
    from ${documentUpdates} u
    where ${updateDocumentId} = ${uuidValue(input.documentId)}
      ${lowerBound}
      ${upperBound}
      and (
        (
          ${updateStart} <> ${updateEnd}
          and not exists (
            select 1
            from ${documentUpdateSpans} s
            where ${spanDocumentId} = ${uuidValue(input.documentId)}
              and ${spanUpdateId} = ${updateId}
          )
        )
        or exists (
          select 1
          from ${documentUpdateSpans} s
          left join ${frontier.recordset}
            on ${frontier.peerId} = ${spanPeerId}
          where ${spanDocumentId} = ${uuidValue(input.documentId)}
            and ${spanUpdateId} = ${updateId}
            and coalesce(${frontier.counter}, 0) < ${spanEndCounter}
        )
      )
    order by ${updateSequence} asc
    ${limit}
  `);
  const candidates: MissingDocumentUpdateCandidate[] = [];
  for (const row of result.rows) {
    const candidate = missingDocumentUpdateCandidateSchema.safeParse(row);
    if (!candidate.success) {
      throw new Error(
        "Unexpected row shape from missing document update candidates query",
      );
    }
    candidates.push(candidate.data);
  }
  return candidates;
}

/** Freeze upper-bound id, sequence, and `documents.update_count` (`0011` trigger, audited by `opsHealth`) in one snapshot. */
export async function readDocumentUpdateUpperBound(
  executor: DatabaseSession,
  documentId: string,
): Promise<DocumentUpdateCursorPosition | null> {
  const [row] = await executor
    .select({
      id: documentUpdates.id,
      sequence: documentUpdates.sequence,
      updateCount: sql<
        number | null
      >`(select ${documents.updateCount} from ${documents} where ${documents.id} = ${documentUpdates.documentId})`,
    })
    .from(documentUpdates)
    .where(eq(documentUpdates.documentId, documentId))
    .orderBy(desc(documentUpdates.sequence))
    .limit(1);
  if (!row) return null;
  if (!Number.isSafeInteger(row.sequence) || row.sequence < 1)
    throw new Error("Invalid document update sequence upper bound");
  return {
    id: row.id,
    sequence: row.sequence,
    ...(typeof row.updateCount === "number"
      ? { updateCount: row.updateCount }
      : {}),
  };
}

export async function readDocumentUpdateSequenceUpperBound(
  executor: DatabaseSession,
  documentId: string,
): Promise<number> {
  return (
    (await readDocumentUpdateUpperBound(executor, documentId))?.sequence ?? 0
  );
}

export async function resolveDocumentUpdateCursorBounds(
  executor: DatabaseSession,
  input: {
    readonly afterUpdateId: string;
    readonly documentId: string;
    readonly upperBoundUpdateId: string;
  },
): Promise<{
  readonly afterSequence: number;
  readonly upperBoundSequence: number;
}> {
  const ids = [...new Set([input.afterUpdateId, input.upperBoundUpdateId])];
  const rows = await executor
    .select({ id: documentUpdates.id, sequence: documentUpdates.sequence })
    .from(documentUpdates)
    .where(
      and(
        eq(documentUpdates.documentId, input.documentId),
        inArray(documentUpdates.id, ids),
      ),
    );
  const sequenceById = new Map(rows.map((row) => [row.id, row.sequence]));
  const afterSequence = sequenceById.get(input.afterUpdateId);
  const upperBoundSequence = sequenceById.get(input.upperBoundUpdateId);
  if (
    afterSequence === undefined ||
    upperBoundSequence === undefined ||
    afterSequence > upperBoundSequence
  ) {
    throw new DocumentUpdateReadError("Document pull cursor is invalid", 400);
  }
  return { afterSequence, upperBoundSequence };
}

export async function hasMissingDocumentUpdatesThroughSequence(
  executor: DatabaseSession,
  input: {
    /** Only updates committed after this position count. */
    readonly afterSequence?: number | undefined;
    readonly documentId: string;
    readonly localVersionVector: string | null;
    readonly upperBoundSequence: number;
  },
): Promise<boolean> {
  const candidates = await listMissingDocumentUpdateCandidates(executor, {
    afterSequence: input.afterSequence,
    documentId: input.documentId,
    limit: 1,
    localVersionVector: input.localVersionVector,
    upperBoundSequence: input.upperBoundSequence,
  });
  return candidates.length > 0;
}

/** A client version vector serialized for frontier SQL queries. */
export interface DocumentVersionFrontier {
  readonly frontierJson: string;
}

/** A decoded client version vector carrying both SQL JSON and peer spans. */
export interface ParsedDocumentVersionFrontier extends DocumentVersionFrontier {
  readonly spans: readonly DocumentPeerSpan[];
}

/** Throws `DocumentUpdateReadError` (400) for a malformed version vector. */
export function parseDocumentVersionFrontier(
  versionVector: string,
): ParsedDocumentVersionFrontier {
  const rows = buildClientFrontierRows(versionVector);
  return {
    frontierJson: serializeClientFrontierRows(rows),
    spans: rows
      .filter((row) => row.counter > 0)
      .map((row) => ({ endCounter: row.counter, peerId: row.peerId })),
  };
}

/**
 * Whether an update of the document committed after `afterSequence` holds an
 * op the version lacks. Only spans count: an update with no span carries no
 * op, so it cannot change what the version saw.
 */
export async function hasDocumentOpsBeyondVersion(
  executor: DatabaseSession,
  input: {
    /** Updates at or before this commit position are not weighed. */
    readonly afterSequence: number;
    readonly documentId: string;
    readonly version: DocumentVersionFrontier;
  },
): Promise<boolean> {
  const spanDocumentId = aliasedColumn("s", documentUpdateSpans.documentId);
  const spanUpdateId = aliasedColumn("s", documentUpdateSpans.updateId);
  const spanPeerId = aliasedColumn("s", documentUpdateSpans.peerId);
  const spanEndCounter = aliasedColumn("s", documentUpdateSpans.endCounter);
  const updateId = aliasedColumn("u", documentUpdates.id);
  const updateSequence = aliasedColumn("u", documentUpdates.sequence);
  const frontier = buildFrontierRecordset(input.version.frontierJson);
  const afterCursor =
    input.afterSequence > 0
      ? sql`and exists (
          select 1
          from ${documentUpdates} u
          where ${updateId} = ${spanUpdateId}
            and ${updateSequence} > ${input.afterSequence}
        )`
      : sql``;
  const result = await executor.execute(sql`
    select 1 as "uncovered"
    from ${documentUpdateSpans} s
    left join ${frontier.recordset}
      on ${frontier.peerId} = ${spanPeerId}
    where ${spanDocumentId} = ${uuidValue(input.documentId)}
      and coalesce(${frontier.counter}, 0) < ${spanEndCounter}
      ${afterCursor}
    limit 1
  `);
  return result.rows.length > 0;
}

/**
 * Whether `version` names an op past the document's committed frontier: a
 * counter past the end of every span committed on that peer. The frontier
 * counts every declared span, including one every reader voided, so it
 * stands for "committed" only on a peer whose frontier no other user can
 * move. `version` is a frontier this module encoded, such as a bind version
 * stored with its binding, and goes to the database as one parameter.
 */
export async function hasDocumentOpsBeyondCommittedFrontier(
  executor: DatabaseSession,
  input: {
    readonly documentId: string;
    readonly version: DocumentVersionFrontier;
  },
): Promise<boolean> {
  const spanDocumentId = aliasedColumn("s", documentUpdateSpans.documentId);
  const spanPeerId = aliasedColumn("s", documentUpdateSpans.peerId);
  const spanEndCounter = aliasedColumn("s", documentUpdateSpans.endCounter);
  const frontier = buildFrontierRecordset(input.version.frontierJson);
  const result = await executor.execute(sql`
    select 1 as "uncommitted"
    from ${frontier.recordset}
    where ${frontier.counter} > 0
      and not exists (
        select 1
        from ${documentUpdateSpans} s
        where ${spanDocumentId} = ${uuidValue(input.documentId)}
          and ${spanPeerId} = ${frontier.peerId}
          and ${spanEndCounter} >= ${frontier.counter}
      )
    limit 1
  `);
  return result.rows.length > 0;
}

export async function listMissingDocumentUpdatePage(
  executor: DatabaseSession,
  input: {
    readonly afterSequence: number;
    readonly documentId: string;
    readonly localVersionVector: string | null;
    readonly maxSerializedBytes: number;
    readonly maxUpdates: number;
    readonly minLsn?: string | undefined;
    readonly upperBoundSequence: number;
  },
): Promise<MissingDocumentUpdatePage> {
  await assertMinLsnSatisfied(executor, input.minLsn);
  if (input.afterSequence >= input.upperBoundSequence) {
    assertValidClientFrontier(input.localVersionVector);
    // `hasMore: false` needs no `lastUpdateId`; inverted cursors fail earlier.
    return {
      hasMore: false,
      lastUpdateId: null,
      lastSequence: input.afterSequence,
      updates: [],
      writeHeaders: new Map(),
    };
  }
  const candidates = await listMissingDocumentUpdateCandidates(executor, {
    afterSequence: input.afterSequence,
    documentId: input.documentId,
    limit: input.maxUpdates + 1,
    localVersionVector: input.localVersionVector,
    upperBoundSequence: input.upperBoundSequence,
  });
  const pageCandidates = candidates.slice(0, input.maxUpdates);
  // Size the page from stored lengths before loading it. Ciphertext is not
  // the only variable-size column, so a page sized by byte_length alone could
  // materialize an unbounded aggregate of version vectors and hashes before
  // the exact trims run. A sync response entry carries at least its floor, so
  // no row past the floor prefix can be in a response page, and none loads.
  const loadable = prefixWithinResponseByteFloors(
    pageCandidates,
    await listDocumentUpdateResponseByteFloors(
      executor,
      pageCandidates.map(({ id }) => id),
    ),
    input.maxSerializedBytes,
  );
  if (!loadable) {
    throw new DocumentUpdateReadError(
      "Document update changed while loading page; retry",
      409,
    );
  }
  const rows = await loadDocumentUpdatePageRows(
    executor,
    loadable.map(({ id }) => id),
  );
  const byId = new Map(rows.map((row) => [row.update.id, row]));
  const writeHeaders = new Map<string, DocumentUpdatePageWriteHeader>();
  const loaded = loadable.map((candidate) => {
    const row = byId.get(candidate.id);
    if (!row || row.update.sequence !== candidate.sequence)
      throw new DocumentUpdateReadError(
        "Document update changed while loading page; retry",
        409,
      );
    if (row.writeHeader) writeHeaders.set(row.update.id, row.writeHeader);
    return row.update;
  });
  const selected: StoredDocumentUpdate[] = [];
  let selectedBytes = 2; // JSON array brackets.
  for (const update of loaded) {
    const updateBytes = Buffer.byteLength(JSON.stringify(update), "utf8");
    const addedBytes = updateBytes + (selected.length === 0 ? 0 : 1);
    if (selectedBytes + addedBytes > input.maxSerializedBytes) {
      break;
    }
    selected.push(update);
    selectedBytes += addedBytes;
  }
  if (candidates.length > 0 && selected.length === 0) {
    throw new DocumentUpdateReadError(
      "Document update exceeds the pull page byte ceiling",
      409,
    );
  }

  return {
    hasMore: selected.length < candidates.length,
    lastUpdateId: selected.at(-1)?.id ?? null,
    lastSequence: selected.at(-1)?.sequence ?? input.afterSequence,
    updates: selected,
    writeHeaders,
  };
}
