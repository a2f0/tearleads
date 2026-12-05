import type {
  DocumentDekLogEpochResponse,
  DocumentDekLogResponse,
} from "@tearleads/validators/response";
import {
  DOCUMENT_DEK_LOG_PAGE_LIMIT,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
} from "@tearleads/validators/util";

export interface DocumentDekLogApi {
  getDocumentDekLog(
    documentId: string,
    options?: {
      readonly afterKeyEpoch?: number;
      readonly keyringForEpoch?: number;
    },
  ): Promise<DocumentDekLogResponse | null>;
}

/**
 * A complete document DEK rotation log assembled across bounded pages.
 */
export interface AggregatedDocumentDekLog {
  readonly documentId: string;
  readonly epochs: DocumentDekLogEpochResponse[];
}

function assertDekLogPageMatchesRequest(
  page: {
    readonly documentId: string;
    readonly epochs: readonly { readonly contentKeyEpoch: number }[];
  },
  documentId: string,
  afterKeyEpoch: number,
): void {
  if (page.documentId !== documentId) {
    throw new Error("Document DEK log page is for the wrong document");
  }
  let previousEpoch = afterKeyEpoch;
  for (const epoch of page.epochs) {
    if (epoch.contentKeyEpoch <= previousEpoch) {
      throw new Error("Document DEK log page is out of order");
    }
    previousEpoch = epoch.contentKeyEpoch;
  }
}

function lastDekEpochWithinCeiling(
  page: DocumentDekLogResponse,
  collectedEpochs: number,
): number | undefined {
  if (collectedEpochs > MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    throw new Error("Document DEK log exceeds the maximum content-key epoch");
  }
  const lastEpoch = page.epochs.at(-1)?.contentKeyEpoch;
  if (lastEpoch !== undefined && lastEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    throw new Error("Document DEK log exceeds the maximum content-key epoch");
  }
  return lastEpoch;
}

/**
 * Fetches a document's complete DEK rotation log across bounded pages
 * (`GET /documents/{documentId}/dek-log`), enforcing monotonic cursors,
 * full non-final pages, and the protocol's lifetime epoch ceiling.
 */
export async function fetchDocumentDekLog(input: {
  readonly apiClient: DocumentDekLogApi;
  readonly documentId: string;
  /** Ask for at most one epoch's sealed DEK keyring per walk. */
  readonly keyringForEpoch?: number | undefined;
}): Promise<AggregatedDocumentDekLog> {
  const epochs: DocumentDekLogEpochResponse[] = [];
  let afterKeyEpoch = 0;
  let options: { afterKeyEpoch?: number; keyringForEpoch?: number } =
    input.keyringForEpoch === undefined
      ? {}
      : { keyringForEpoch: input.keyringForEpoch };
  const maxPages =
    Math.ceil(MAX_DOCUMENT_CONTENT_KEY_EPOCH / DOCUMENT_DEK_LOG_PAGE_LIMIT) + 1;
  let pages = 0;

  while (afterKeyEpoch < MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    pages += 1;
    if (pages > maxPages) {
      throw new Error("Document DEK log exceeds its page budget");
    }
    const page = await input.apiClient.getDocumentDekLog(
      input.documentId,
      options,
    );
    if (!page) {
      throw new Error("Document DEK log is unavailable");
    }
    if (page.hasMore && page.epochs.length < DOCUMENT_DEK_LOG_PAGE_LIMIT) {
      throw new Error("Document DEK log page is short but claims more");
    }
    assertDekLogPageMatchesRequest(page, input.documentId, afterKeyEpoch);
    epochs.push(...page.epochs);
    const lastEpoch = lastDekEpochWithinCeiling(page, epochs.length);
    if (!page.hasMore) {
      return { documentId: page.documentId, epochs };
    }
    if (lastEpoch === undefined || lastEpoch <= afterKeyEpoch) {
      throw new Error("Document DEK log page did not advance");
    }
    afterKeyEpoch = lastEpoch;
    options = { ...options, afterKeyEpoch: lastEpoch };
  }

  throw new Error("Document DEK log exceeds the maximum content-key epoch");
}
