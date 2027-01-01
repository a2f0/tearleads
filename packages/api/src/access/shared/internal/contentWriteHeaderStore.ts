import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  blobContentWriteHeaders,
  documentContentWriteHeaders,
} from "@tearleads/api-shared/schema";
import { KeyingVerificationError, type WriteHeader } from "@tearleads/crypto";
import { type AnyColumn, eq } from "drizzle-orm";
import { canonicalJsonEquals } from "../../../utils/canonicalJson";

interface ContentWriteHeaderInput {
  readonly header: WriteHeader;
  readonly headerHash: string;
}

/** The signed write header as the store holds it. */
interface StoredContentWriteHeader {
  readonly header: WriteHeader;
  readonly headerHash: string;
}

/** The columns a write-header insert returns and a retry reads back. */
export function writeHeaderColumns<
  TTable extends { readonly header: AnyColumn; readonly headerHash: AnyColumn },
>(table: TTable): Pick<TTable, "header" | "headerHash"> {
  return { header: table.header, headerHash: table.headerHash };
}

/** The header-derived columns common to every content write-header insert. */
export function commonWriteHeaderValues(input: ContentWriteHeaderInput) {
  const { contentKeyEpoch, contentRecordId, nonceDomainHash, organizationId } =
    input.header;
  return {
    contentKeyEpoch,
    contentRecordId,
    header: input.header,
    headerHash: input.headerHash,
    nonceDomainHash,
    organizationId,
  };
}

export async function firstStoredWriteHeader(
  query: PromiseLike<readonly StoredContentWriteHeader[]>,
): Promise<StoredContentWriteHeader | null> {
  const [row] = await query;
  return row ?? null;
}

type WriteHeaderTableSpec =
  | {
      readonly recordIdColumn: typeof documentContentWriteHeaders.updateId;
      readonly table: typeof documentContentWriteHeaders;
    }
  | {
      readonly recordIdColumn: typeof blobContentWriteHeaders.recordId;
      readonly table: typeof blobContentWriteHeaders;
    };

export function loadStoredWriteHeaderById(
  spec: WriteHeaderTableSpec,
  recordId: string,
  executor: DatabaseSession,
): Promise<StoredContentWriteHeader | null> {
  return firstStoredWriteHeader(
    executor
      .select(writeHeaderColumns(spec.table))
      .from(spec.table)
      .where(eq(spec.recordIdColumn, recordId))
      .limit(1),
  );
}

export function writeHeaderKindOptions(
  objectKind: WriteHeader["objectKind"],
  createError: (message: string) => Error,
) {
  const label = objectKind === "document" ? "Document" : "Blob";
  return {
    createConflictError: () => createError(`${label} write header conflict`),
    createObjectMismatchError: () =>
      createError(`${label} write header does not match ${objectKind}`),
    expectedObjectKind: objectKind,
  };
}

interface ContentWriteHeaderRow extends StoredContentWriteHeader {
  readonly recordId: string;
}

interface CreateContentWriteHeaderStoreOptions<
  TInput extends ContentWriteHeaderInput,
  TRow extends ContentWriteHeaderRow,
> {
  readonly createConflictError: () => Error;
  readonly createObjectMismatchError: () => Error;
  readonly ensureContentKeyEpoch?:
    | ((contentKeyEpoch: number) => void)
    | undefined;
  readonly expectedObjectKind: WriteHeader["objectKind"];
  readonly getObjectId: (input: TInput) => string;
  readonly getRecordId: (input: TInput) => string;
  /** The stored header from the insert's `RETURNING` (null on conflict). */
  readonly insert: (
    input: TInput,
    executor: DatabaseSession,
  ) => Promise<StoredContentWriteHeader | null>;
  readonly list: (
    recordIds: readonly string[],
    executor: DatabaseSession,
  ) => Promise<readonly TRow[]>;
  readonly loadStoredHeader: (
    recordId: string,
    executor: DatabaseSession,
  ) => Promise<StoredContentWriteHeader | null>;
}

/**
 * Other devices verify the stored header's signature while the writer keeps
 * its own signed copy, so a store that normalizes it (a dropped millisecond)
 * must fail the writing transaction, on a fresh insert and on a retry.
 */
export function assertStoredWriteHeaderVerbatim(
  stored: StoredContentWriteHeader,
  input: ContentWriteHeaderInput,
): void {
  if (
    stored.headerHash !== input.headerHash ||
    !canonicalJsonEquals(stored.header, input.header)
  ) {
    throw new KeyingVerificationError(
      "invalid_shape",
      "Stored write header does not preserve the signed header verbatim",
    );
  }
}

export function createContentWriteHeaderStore<
  TInput extends ContentWriteHeaderInput,
  TRow extends ContentWriteHeaderRow = ContentWriteHeaderRow,
>(options: CreateContentWriteHeaderStoreOptions<TInput, TRow>) {
  return {
    list: async (
      recordIds: readonly string[],
      executor: DatabaseSession,
    ): Promise<Map<string, Omit<TRow, "recordId">>> => {
      const uniqueRecordIds = [...new Set(recordIds)];
      if (uniqueRecordIds.length === 0) {
        return new Map();
      }

      const rows = await options.list(uniqueRecordIds, executor);
      return new Map(
        rows.map((row) => {
          const { recordId, ...stored } = row;
          return [recordId, stored];
        }),
      );
    },
    store: async (input: TInput, executor: DatabaseSession): Promise<void> => {
      if (
        input.header.objectKind !== options.expectedObjectKind ||
        input.header.objectId !== options.getObjectId(input)
      ) {
        throw options.createObjectMismatchError();
      }
      options.ensureContentKeyEpoch?.(input.header.contentKeyEpoch);

      const inserted = await options.insert(input, executor);
      if (inserted) {
        assertStoredWriteHeaderVerbatim(inserted, input);
        return;
      }

      const existing = await options.loadStoredHeader(
        options.getRecordId(input),
        executor,
      );
      if (existing?.headerHash !== input.headerHash) {
        throw options.createConflictError();
      }
      assertStoredWriteHeaderVerbatim(existing, input);
    },
  };
}
