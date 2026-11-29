import {
  DEFAULT_CONTAINER_DOCUMENT_LANE_PAGE_LIMIT,
  MAX_CONTAINER_DOCUMENT_LANE_PAGE_TOTAL,
  MAX_CONTAINER_DOCUMENT_LANES,
} from "@tearleads/validators/request";
import type { SyncWatermark } from "@tearleads/validators/response";
import type {
  ContainerDocumentDiscoveryApi,
  ContainerDocumentHeadLaneLister,
  ContainerDocumentLaneLister,
  ContainerDocumentLaneListing,
  ContainerDocumentLanePage,
  ContainerDocumentLaneRows,
  ContainerDocumentTombstone,
  ListContainerDocumentsResponse,
  ListedContainerDocument,
  ListedContainerDocumentHead,
} from "./documentDiscoveryTypes";
import {
  changesDiscoveryOrder,
  isPublicationWatermark,
} from "./publicationWatermark";

type ContainerDocumentLaneApi = Pick<
  ContainerDocumentDiscoveryApi,
  "listContainerDocumentLanes"
>;

/**
 * Rows each lane may return so a full batch stays within the single-page
 * maximum; a lone lane keeps the ordinary page size.
 */
function laneLimit(laneCount: number): number {
  return Math.max(
    1,
    Math.min(
      DEFAULT_CONTAINER_DOCUMENT_LANE_PAGE_LIMIT,
      Math.floor(MAX_CONTAINER_DOCUMENT_LANE_PAGE_TOTAL / laneCount),
    ),
  );
}

let listingSequence = 0;

/**
 * The lane id prefix of a listing, which decides whether the API client may
 * answer it from an identical request already in flight.
 *
 * - A listing of full rows must show what was committed before it was asked
 *   for, because it settles the request a tree listing recorded, or
 *   acknowledges the hint that forced it. Its lane ids are its own, as each
 *   reconnect crawl's parent-lane listings are, so no other request is
 *   identical and it never joins one.
 * - A listing of heads settles nothing, so an answer to an identical request
 *   sent a moment earlier will do: its lane ids are the same for the same
 *   lanes. The shape is part of what makes two requests identical in the API
 *   client, so it joins only another listing of heads.
 */
function laneIdPrefix(headsOnly: boolean): string {
  if (headsOnly) return "j";
  listingSequence += 1;
  return `d${listingSequence}`;
}

/**
 * One page per requested lane from a single batched request, `null` for a
 * lane the server rejected, or `null` overall when the request failed.
 */
async function requestContainerDocumentLanePages(
  apiClient: ContainerDocumentLaneApi,
  lanes: Parameters<ContainerDocumentLaneLister>[0],
  options: { readonly headsOnly: boolean; readonly reportErrors: boolean },
): Promise<ReadonlyArray<ListContainerDocumentsResponse | null> | null> {
  const limit = laneLimit(lanes.length);
  const prefix = laneIdPrefix(options.headsOnly);
  const requested = lanes.map((lane, index) => ({
    containerId: lane.containerId,
    ...(options.headsOnly ? { headsOnly: true as const } : {}),
    laneId: `${prefix}-${index}`,
    limit,
    watermark: lane.watermark,
  }));
  const response = await apiClient.listContainerDocumentLanes(
    { lanes: requested },
    { reportErrors: options.reportErrors },
  );
  if (!response) return null;
  const resultsByLaneId = new Map(
    response.results.map((result) => [result.laneId, result]),
  );
  return requested.map(({ laneId }) => {
    const result = resultsByLaneId.get(laneId);
    return result && "page" in result ? result.page : null;
  });
}

/**
 * Lists one page of full rows per requested lane in a single batched
 * request, which never joins one already in flight. A lane the server
 * rejected yields `null` for that lane only; a failed request yields `null`
 * for the batch.
 *
 * The API client refuses a whole response in which any lane answers in the
 * shape it did not ask for, so through it a mismatch fails the batch. The
 * check here is the backstop for any other implementation of the listing
 * port: a page that carries heads is no answer to a lane that asked for
 * full rows, and counts as rejected.
 */
export async function listContainerDocumentLanesFromApi(
  apiClient: ContainerDocumentLaneApi,
  lanes: Parameters<ContainerDocumentLaneLister>[0],
  reportErrors = true,
): ReturnType<ContainerDocumentLaneLister> {
  const pages = await requestContainerDocumentLanePages(apiClient, lanes, {
    headsOnly: false,
    reportErrors,
  });
  return (
    pages?.map((page) => (page && page.heads === undefined ? page : null)) ??
    null
  );
}

/**
 * Lists one page of heads per requested lane in a single batched request,
 * for a caller that applies no row: it settles nothing, so it reports no
 * error and an identical heads listing already on its way will do.
 *
 * The API client refuses a whole response in which any lane answers in the
 * shape it did not ask for, so through it a mismatch fails the batch and
 * every lane the request carried is unavailable. The check here is the
 * backstop for any other implementation of the listing port: a lane answered
 * with full rows, or with heads beside full rows, counts as rejected, like a
 * lane the server refused.
 */
export async function listContainerDocumentHeadLanesFromApi(
  apiClient: ContainerDocumentLaneApi,
  lanes: Parameters<ContainerDocumentHeadLaneLister>[0],
): ReturnType<ContainerDocumentHeadLaneLister> {
  const pages = await requestContainerDocumentLanePages(apiClient, lanes, {
    headsOnly: true,
    reportErrors: false,
  });
  return (
    pages?.map((page) =>
      page?.heads && page.items.length === 0
        ? {
            hasMore: page.hasMore,
            items: page.heads,
            nextWatermark: page.nextWatermark,
            tombstones: page.tombstones,
          }
        : null,
    ) ?? null
  );
}

interface PendingContainerDocumentLane<Row> {
  readonly containerId: string;
  readonly isFullListing: boolean;
  readonly items: Row[];
  readonly tombstones: ContainerDocumentTombstone[];
  watermark: SyncWatermark | null;
  isContinuation: boolean;
  seenWatermarks: Set<string>;
  seenRows: Set<string>;
}

function cursorKey(watermark: SyncWatermark) {
  return JSON.stringify([watermark.id, watermark.updatedAt]);
}

/** What makes a listed row the same row when a later page serves it again. */
type RowIdentity<Row> = (row: Row) => ReadonlyArray<string | number>;

const summaryIdentity: RowIdentity<ListedContainerDocument> = (item) => [
  item.id,
  item.updatedAt,
  item.currentAccessStateHash,
];

/**
 * A head carries no timestamp, so a head served again is the same row while
 * its update count and access head stand. A document republished between two
 * pages with neither changed reads as a replay, and its lane is unavailable
 * until the next listing.
 */
const headIdentity: RowIdentity<ListedContainerDocumentHead> = (head) => [
  head.id,
  head.updateCount,
  head.currentAccessEpoch,
  head.currentAccessStateHash,
];

function repeatedContinuation<Row>(
  lane: PendingContainerDocumentLane<Row>,
  page: ContainerDocumentLanePage<Row>,
  rowIdentity: RowIdentity<Row>,
) {
  const watermark = page.nextWatermark;
  if (watermark) {
    const cursor = cursorKey(watermark);
    // A final page may echo the cursor it was requested from: it ends the
    // lane, so it cannot cycle. Its rows still face the replay check below.
    const settlesAtRequest =
      !page.hasMore &&
      lane.watermark !== null &&
      cursorKey(lane.watermark) === cursor;
    if (lane.seenWatermarks.has(cursor) && !settlesAtRequest) return true;
    lane.seenWatermarks.add(cursor);
  }
  // Publication cursors have a fresh IV on every seal. Check durable row
  // identities even on a final page before a full listing can prove absence.
  const positions = [
    ...page.items.map((item) => JSON.stringify(["item", ...rowIdentity(item)])),
    ...page.tombstones.map((row) =>
      JSON.stringify([
        "removed",
        row.containerId,
        row.documentId,
        row.updatedAt,
      ]),
    ),
  ];
  if (!positions.length && page.hasMore && watermark) return true;
  for (const position of positions) {
    if (lane.seenRows.has(position)) return true;
    lane.seenRows.add(position);
  }
  return false;
}

function removedDocumentPlacements(
  listed: ReadonlyMap<string, ContainerDocumentLaneListing>,
) {
  const removals = new Map<string, Set<string>>();
  for (const lane of listed.values()) {
    if (
      !lane ||
      lane === "unavailable" ||
      !isPublicationWatermark(lane.nextWatermark)
    )
      continue;
    for (const row of lane.tombstones) {
      const containers = removals.get(row.documentId) ?? new Set<string>();
      containers.add(row.containerId);
      removals.set(row.documentId, containers);
    }
  }
  return removals;
}

// Publication-ordered lanes exclude historical unlinks for live placements.
// Check the whole fetched batch before applying a lane: a linked document
// carries its placements in other containers as well as the queried one.
function discardConflictingDocumentPages(
  listed: Map<string, ContainerDocumentLaneListing>,
) {
  const removals = removedDocumentPlacements(listed);
  if (!removals.size) return;
  const conflicted = new Set<string>();
  for (const [id, lane] of listed) {
    if (!lane || lane === "unavailable") continue;
    for (const item of lane.items) {
      const removed = removals.get(item.id);
      if (!removed) continue;
      for (const linked of item.linkedContainerIds.filter((container) =>
        removed.has(container),
      )) {
        conflicted.add(id);
        conflicted.add(linked);
      }
    }
  }
  for (const id of conflicted) listed.set(id, "unavailable");
}

type ContainerDocumentLaneRequests = ReadonlyArray<{
  readonly containerId: string;
  readonly watermark: SyncWatermark | null;
}>;

/**
 * Pages every lane to exhaustion, batching first pages and continuations
 * alike. Each container keeps its own watermark, so one lane's failure or
 * continuation never changes another lane's result. A failed request marks
 * only the lanes it carried unavailable; the other batches still list.
 */
async function pageContainerDocumentLanes<Row>(input: {
  readonly lanes: ContainerDocumentLaneRequests;
  readonly listLanes: (
    lanes: ContainerDocumentLaneRequests,
  ) => Promise<ReadonlyArray<ContainerDocumentLanePage<Row> | null> | null>;
  readonly rowIdentity: RowIdentity<Row>;
}): Promise<Map<string, ContainerDocumentLaneRows<Row>>> {
  const listed = new Map<string, ContainerDocumentLaneRows<Row>>();
  const pending: PendingContainerDocumentLane<Row>[] = [];
  const queued = new Set<string>();
  for (const { containerId, watermark } of input.lanes) {
    if (queued.has(containerId)) continue;
    queued.add(containerId);
    pending.push({
      containerId,
      isFullListing: watermark === null,
      isContinuation: false,
      seenWatermarks: new Set(watermark ? [cursorKey(watermark)] : []),
      seenRows: new Set(),
      items: [],
      tombstones: [],
      watermark,
    });
  }

  while (pending.length > 0) {
    const batch = pending.splice(0, MAX_CONTAINER_DOCUMENT_LANES);
    const pages = await input.listLanes(
      batch.map(({ containerId, watermark }) => ({ containerId, watermark })),
    );
    if (!pages) {
      for (const lane of batch) listed.set(lane.containerId, "unavailable");
      continue;
    }
    batch.forEach((lane, index) => {
      const page = pages[index] ?? null;
      if (!page) {
        listed.set(lane.containerId, null);
        return;
      }
      if (
        changesDiscoveryOrder(
          lane.watermark,
          page.nextWatermark,
          lane.isContinuation,
        ) ||
        repeatedContinuation(lane, page, input.rowIdentity)
      ) {
        listed.set(lane.containerId, "unavailable");
        return;
      }
      lane.items.push(...page.items);
      lane.tombstones.push(...page.tombstones);
      lane.watermark = page.nextWatermark;
      if (!page.hasMore) {
        listed.set(lane.containerId, {
          isFullListing: lane.isFullListing,
          items: lane.items,
          nextWatermark: lane.watermark,
          tombstones: lane.tombstones,
        });
      } else if (lane.watermark) {
        lane.isContinuation = true;
        pending.push(lane);
      } else {
        listed.set(lane.containerId, null);
      }
    });
  }
  return listed;
}

/**
 * Pages every lane to exhaustion ({@link pageContainerDocumentLanes}), then
 * discards the pages of a batch whose placements contradict each other.
 */
export async function listAllContainerDocumentLanes(input: {
  readonly lanes: ContainerDocumentLaneRequests;
  readonly listContainerDocumentLanes: ContainerDocumentLaneLister;
}): Promise<ReadonlyMap<string, ContainerDocumentLaneListing>> {
  const listed = await pageContainerDocumentLanes({
    lanes: input.lanes,
    listLanes: input.listContainerDocumentLanes,
    rowIdentity: summaryIdentity,
  });
  discardConflictingDocumentPages(listed);
  return listed;
}

/**
 * Pages every lane's heads to exhaustion, from no watermark, with the bounds
 * and replay checks of {@link listAllContainerDocumentLanes}. A head names no
 * placement, so there is none for a tombstone in the batch to contradict:
 * the caller applies no row, and each lane stands as it was served.
 */
export function listAllContainerDocumentHeadLanes(input: {
  readonly containerIds: ReadonlyArray<string>;
  readonly listContainerDocumentHeadLanes: ContainerDocumentHeadLaneLister;
}): Promise<
  ReadonlyMap<string, ContainerDocumentLaneRows<ListedContainerDocumentHead>>
> {
  return pageContainerDocumentLanes({
    lanes: input.containerIds.map((containerId) => ({
      containerId,
      watermark: null,
    })),
    listLanes: input.listContainerDocumentHeadLanes,
    rowIdentity: headIdentity,
  });
}

/** Loads each lane's persisted watermark, then lists every lane in batches. */
export async function listContainerDocumentsFromWatermarks(input: {
  readonly containerIds: ReadonlyArray<string>;
  readonly listContainerDocumentLanes: ContainerDocumentLaneLister;
  readonly loadContainerDocumentWatermark: (
    containerId: string,
  ) => Promise<SyncWatermark | null>;
}): Promise<ReadonlyMap<string, ContainerDocumentLaneListing>> {
  const lanes: Array<{ containerId: string; watermark: SyncWatermark | null }> =
    [];
  for (const containerId of new Set(input.containerIds)) {
    lanes.push({
      containerId,
      watermark: await input.loadContainerDocumentWatermark(containerId),
    });
  }
  return listAllContainerDocumentLanes({
    lanes,
    listContainerDocumentLanes: input.listContainerDocumentLanes,
  });
}
