import { Buffer } from "node:buffer";
import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  documentContentWriteHeaders,
  documentUpdates,
} from "@tearleads/api-shared/schema";
import type { DocumentUpdateRecord } from "@tearleads/loro/server";
import { eq, getTableColumns, inArray } from "drizzle-orm";

/** A committed document update row with its encrypted payload. */
export type StoredDocumentUpdate = Omit<
  DocumentUpdateRecord,
  "encryptedData"
> & {
  encryptedData: string;
};

/** Only call after selecting the prefix bounded by response byte floors. */
export async function loadDocumentUpdatePageRows(
  executor: DatabaseSession,
  ids: readonly string[],
) {
  if (ids.length === 0) return [];
  return executor
    .select({
      update: getTableColumns(documentUpdates),
      writeHeader: {
        authorizationTargets: documentContentWriteHeaders.authorizationTargets,
        header: documentContentWriteHeaders.header,
        headerHash: documentContentWriteHeaders.headerHash,
      },
    })
    .from(documentUpdates)
    .leftJoin(
      documentContentWriteHeaders,
      eq(documentContentWriteHeaders.updateId, documentUpdates.id),
    )
    .where(inArray(documentUpdates.id, [...ids]));
}

export type DocumentUpdatePageWriteHeader = NonNullable<
  Awaited<ReturnType<typeof loadDocumentUpdatePageRows>>[number]["writeHeader"]
>;

type LoadedDocumentUpdatePageRow = Awaited<
  ReturnType<typeof loadDocumentUpdatePageRows>
>[number];

function requireLoadedPageUpdate(
  row: LoadedDocumentUpdatePageRow | undefined,
  expectedSequence: number,
  createConflictError: (message: string) => Error,
): StoredDocumentUpdate {
  if (!row || row.update.sequence !== expectedSequence) {
    throw createConflictError(
      "Document update changed while loading page; retry",
    );
  }
  if (row.update.encryptedData === null) {
    throw createConflictError(
      "Document update payload is missing; run baseline retirement migration",
    );
  }
  return { ...row.update, encryptedData: row.update.encryptedData };
}

export function selectLoadedPageUpdatesWithinBytes(input: {
  readonly afterSequence: number;
  readonly candidates: ReadonlyArray<{
    readonly id: string;
    readonly sequence: number;
  }>;
  readonly createConflictError: (message: string) => Error;
  readonly loadable: ReadonlyArray<{
    readonly id: string;
    readonly sequence: number;
  }>;
  readonly maxSerializedBytes: number;
  readonly rowsById: ReadonlyMap<string, LoadedDocumentUpdatePageRow>;
}) {
  const writeHeaders = new Map<string, DocumentUpdatePageWriteHeader>();
  const loaded: StoredDocumentUpdate[] = [];
  for (const candidate of input.loadable) {
    const row = input.rowsById.get(candidate.id);
    const update = requireLoadedPageUpdate(
      row,
      candidate.sequence,
      input.createConflictError,
    );
    if (row?.writeHeader) writeHeaders.set(update.id, row.writeHeader);
    loaded.push(update);
  }
  const selected: StoredDocumentUpdate[] = [];
  let selectedBytes = 2; // JSON array brackets.
  for (const update of loaded) {
    const updateBytes = Buffer.byteLength(JSON.stringify(update), "utf8");
    const addedBytes = updateBytes + (selected.length === 0 ? 0 : 1);
    if (selectedBytes + addedBytes > input.maxSerializedBytes) break;
    selected.push(update);
    selectedBytes += addedBytes;
  }
  if (input.candidates.length > 0 && selected.length === 0) {
    throw input.createConflictError(
      "Document update exceeds the pull page byte ceiling",
    );
  }
  return {
    hasMore: selected.length < input.candidates.length,
    lastUpdateId: selected.at(-1)?.id ?? null,
    lastSequence: selected.at(-1)?.sequence ?? input.afterSequence,
    updates: selected,
    writeHeaders,
  };
}
