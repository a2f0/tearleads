import type { ApiClient } from "@tearleads/api-client";
import type {
  DocumentEditAttributionRangeResponse,
  DocumentEditAttributionResponse,
  DocumentEditAttributionSegmentResponse,
} from "@tearleads/validators/response";
import type { ContainerContents } from "../containerContents";

const MAX_COMPACT_SEGMENTS = 2_000;
const RANGE_PAGE_LIMIT = 500;
const MAX_RANGES = 20_000;
const MAX_RANGE_PAGES = MAX_RANGES / RANGE_PAGE_LIMIT;

/**
 * Host-provided reader returning final void update IDs recorded by the active
 * verdict judge for a remote document, or `null` when the local verdict store
 * is unavailable (for example while the engine is opening, switching
 * identities, or waiting on a tab lock). Returning `null` fails closed so
 * attribution reads report unavailable rather than serving unfiltered server
 * attribution.
 */
export type EngineShellDocumentFinalVoidUpdateIdsLoader = (
  documentId: string,
) => Promise<ReadonlyArray<string> | null>;

function appendCompactSegment(
  segments: DocumentEditAttributionSegmentResponse[],
  range: DocumentEditAttributionRangeResponse,
): boolean {
  const next: DocumentEditAttributionSegmentResponse = {
    authorityKind: range.authorityKind,
    endCounter: range.endCounter,
    peerId: range.peerId,
    startCounter: range.startCounter,
    writerKeyFingerprint: range.writerKeyFingerprint,
    writerUserId: range.writerUserId,
  };
  const prev = segments.at(-1);
  if (
    prev &&
    prev.endCounter === next.startCounter &&
    prev.peerId === next.peerId &&
    prev.writerUserId === next.writerUserId &&
    prev.writerKeyFingerprint === next.writerKeyFingerprint &&
    prev.authorityKind === next.authorityKind
  ) {
    prev.endCounter = next.endCounter;
    return true;
  }
  if (segments.length >= MAX_COMPACT_SEGMENTS) return false;
  segments.push(next);
  return true;
}

async function resolveVoidUpdateIds(
  documentId: string,
  loader: EngineShellDocumentFinalVoidUpdateIdsLoader | undefined,
): Promise<ReadonlyArray<string> | null> {
  if (!loader) return [];
  return loader(documentId);
}

/**
 * Loads one page of per-upload attribution ranges, removing any ranges whose
 * upload was locally judged final-void by this device and returning the active
 * final void update IDs so range readers invalidate cached history if local
 * void verdicts change. Fails closed when the host's verdict reader reports
 * the local verdict store unavailable (`null`).
 */
export async function loadShellDocumentAttributionRanges(
  apiClient: Pick<ApiClient, "listDocumentEditAttributionRanges">,
  query: Parameters<ContainerContents["loadDocumentAttributionRanges"]>[0],
  loadFinalVoidUpdateIds?:
    | EngineShellDocumentFinalVoidUpdateIdsLoader
    | undefined,
) {
  const voidUpdateIds = await resolveVoidUpdateIds(
    query.documentId,
    loadFinalVoidUpdateIds,
  );
  if (voidUpdateIds === null) {
    throw new Error(
      `Edit attribution ranges were unavailable for document ${query.documentId}: local void verdicts are unavailable.`,
    );
  }
  const page = await apiClient.listDocumentEditAttributionRanges(
    query.documentId,
    {
      cursor: query.cursor,
      expectedRevision: query.expectedRevision,
      limit: query.limit,
    },
  );
  if (!page) {
    throw new Error(
      `Edit attribution ranges were unavailable for document ${query.documentId}.`,
    );
  }
  if (page.documentId !== query.documentId) {
    throw new Error(
      `Edit attribution ranges belonged to document ${page.documentId}, not ${query.documentId}.`,
    );
  }
  if (voidUpdateIds.length === 0) {
    return { ...page, voidUpdateIds: [] };
  }
  const voids = new Set(voidUpdateIds);
  const items = page.items.filter((range) => !voids.has(range.updateId));
  return { ...page, items, voidUpdateIds: [...voidUpdateIds] };
}

function isAttributionTruncationBoundary(input: {
  readonly complete: boolean;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly pagesRead: number;
  readonly rangesRead: number;
}): boolean {
  if (!input.complete) return true;
  if (!input.hasMore) return false;
  return (
    input.nextCursor === null ||
    input.rangesRead >= MAX_RANGES ||
    input.pagesRead >= MAX_RANGE_PAGES
  );
}

async function rebuildVoidFilteredEditAttribution(
  apiClient: Pick<ApiClient, "listDocumentEditAttributionRanges">,
  documentId: string,
  voids: ReadonlySet<string>,
  requestKey: string | undefined,
): Promise<DocumentEditAttributionResponse | null> {
  const segments: DocumentEditAttributionSegmentResponse[] = [];
  let cursor: string | null = null;
  let revision: number | undefined;
  let rangesRead = 0;
  let pagesRead = 0;

  do {
    const page = await apiClient.listDocumentEditAttributionRanges(
      documentId,
      { cursor, expectedRevision: revision, limit: RANGE_PAGE_LIMIT },
      requestKey,
    );
    if (
      !page ||
      page.documentId !== documentId ||
      (revision !== undefined && page.attributionRevision !== revision)
    ) {
      return null;
    }
    revision = page.attributionRevision;
    pagesRead += 1;
    rangesRead += page.items.length;

    const complete = page.items
      .filter((range) => !voids.has(range.updateId))
      .every((range) => appendCompactSegment(segments, range));
    if (
      isAttributionTruncationBoundary({
        complete,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        pagesRead,
        rangesRead,
      })
    ) {
      return {
        attributionRevision: revision,
        documentId,
        segments,
        truncated: true,
      };
    }
    cursor = page.hasMore ? page.nextCursor : null;
  } while (cursor !== null);

  return {
    attributionRevision: revision,
    documentId,
    segments,
    truncated: false,
  };
}

/**
 * Loads compact edit attribution for `documentId` filtered by this device's
 * final void verdicts (per `docs/attribution-and-loro-updates.md`):
 * - When no final void updates exist locally, uses the single compact endpoint.
 * - When any final void updates exist, pages `/attribution/ranges`, drops
 *   voided updates, and compacts adjacent same-authority segments locally
 *   within `MAX_COMPACT_SEGMENTS`, `MAX_RANGES`, and `MAX_RANGE_PAGES`.
 */
export async function loadShellDocumentEditAttribution(
  apiClient: Pick<
    ApiClient,
    "getDocumentEditAttribution" | "listDocumentEditAttributionRanges"
  >,
  documentId: string,
  loadFinalVoidUpdateIds?:
    | EngineShellDocumentFinalVoidUpdateIdsLoader
    | undefined,
  requestKey?: string | undefined,
): Promise<DocumentEditAttributionResponse | null> {
  const voidUpdateIds = await resolveVoidUpdateIds(
    documentId,
    loadFinalVoidUpdateIds,
  );
  if (voidUpdateIds === null) {
    return null;
  }
  if (voidUpdateIds.length === 0) {
    return requestKey === undefined
      ? apiClient.getDocumentEditAttribution(documentId)
      : apiClient.getDocumentEditAttribution(documentId, requestKey);
  }
  return rebuildVoidFilteredEditAttribution(
    apiClient,
    documentId,
    new Set(voidUpdateIds),
    requestKey,
  );
}
