import type {
  EngineDocumentFolderDigest,
  EngineDocumentShardDigest,
  EngineListAllDocumentsOptions,
} from "@tearleads/core/engine-wasm";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { EngineClient } from "../../engine";
import { mapEngineDocumentSummary } from "./engineDocumentQueryMappers";

/** The most documents the engine returns at once. */
const MAX_PAGE_SIZE = 2_000;

/**
 * How many counted documents to ask for at once. The rest of the page is for
 * those that arrive after the count: a second page could miss one that moves.
 */
const MAX_COUNTED = 1_800;

/** How often to read the same documents before giving up. */
const MAX_READS = 5;

type EngineDocumentFilter = Pick<
  EngineListAllDocumentsOptions,
  "containerId" | "documentKind" | "organizationId" | "requireHydrated"
>;

interface EngineDocumentPage {
  readonly rows: DocumentSummary[];
  /** The fingerprints that the named shards had when `rows` were read. */
  readonly shards: ReadonlyArray<EngineDocumentShardDigest>;
  /** How many documents match, of which `rows` may be only some. */
  readonly totalCount: number;
}

/** One page of a listing, newest first unless `sort` says otherwise. */
async function listEngineDocumentPage(
  client: EngineClient,
  options: EngineListAllDocumentsOptions & { readonly limit: number },
): Promise<EngineDocumentPage> {
  const response = await client.dispatch({
    method: "listAllDocuments",
    options,
  });
  return response.kind === "allDocuments"
    ? {
        rows: response.result.documents.map(mapEngineDocumentSummary),
        shards: response.result.shards,
        totalCount: response.result.totalCount,
      }
    : { rows: [], shards: [], totalCount: 0 };
}

function compareNewestFirst(
  left: DocumentSummary,
  right: DocumentSummary,
): number {
  if (left.updatedAt !== right.updatedAt) {
    return left.updatedAt < right.updatedAt ? 1 : -1;
  }
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/** The shard of a document, as the engine's `substr(local_id, -2)` has it. */
function shardOf(localId: string): string {
  return Array.from(localId).slice(-2).join("");
}

/** Puts as many shards into each read as one page can hold, with room. */
function* pagesOfShards(
  digests: ReadonlyArray<EngineDocumentShardDigest>,
): Generator<string[]> {
  let page: string[] = [];
  let count = 0;
  for (const { documentCount, shard } of digests) {
    if (page.length > 0 && count + documentCount > MAX_COUNTED) {
      yield page;
      page = [];
      count = 0;
    }
    page.push(shard);
    count += documentCount;
  }
  if (page.length > 0) yield page;
}

interface ShardsRead {
  /**
   * The fingerprint of each shard's documents, or null when the shard changed
   * between two pages, so that no fingerprint stands for what was read.
   */
  readonly contents: ReadonlyMap<string, string | null>;
  readonly rowsById: ReadonlyMap<string, DocumentSummary>;
}

/** Keeps a fingerprint only if every page came with the same one. */
function addContents(
  contents: Map<string, string | null>,
  shards: ReadonlyArray<EngineDocumentShardDigest>,
  isFirstPage: boolean,
): void {
  for (const { content, shard } of shards) {
    const isSame = isFirstPage || contents.get(shard) === content;
    contents.set(shard, isSame ? content : null);
  }
}

/**
 * One page holds the documents of some shards, unless documents arrived since
 * the shards were counted or a single shard is larger than a page. A save
 * between two such pages can move a document past the place that is read next.
 * Then there are fewer rows than the first page counted, and this returns null.
 */
async function readShardsOnce(
  client: EngineClient,
  filter: EngineDocumentFilter,
  shards: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
): Promise<ShardsRead | null> {
  const contents = new Map<string, string | null>();
  const rowsById = new Map<string, DocumentSummary>();
  let expected = 0;
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    signal?.throwIfAborted();
    const page = await listEngineDocumentPage(client, {
      ...filter,
      limit: MAX_PAGE_SIZE,
      offset,
      shards,
    });
    if (offset === 0) expected = page.totalCount;
    addContents(contents, page.shards, offset === 0);
    for (const row of page.rows) rowsById.set(row.id, row);
    if (
      page.rows.length === 0 ||
      offset + page.rows.length >= page.totalCount
    ) {
      return rowsById.size >= expected ? { contents, rowsById } : null;
    }
  }
}

/** Every document of some shards, or an error: never only some of them. */
async function readShards(
  client: EngineClient,
  filter: EngineDocumentFilter,
  shards: ReadonlyArray<string>,
  signal?: AbortSignal | undefined,
): Promise<ShardsRead> {
  for (let reads = 0; reads < MAX_READS; reads += 1) {
    const read = await readShardsOnce(client, filter, shards, signal);
    if (read) return read;
  }
  throw new Error("The documents kept changing while they were read.");
}

async function digestDocuments(
  client: EngineClient,
  { containerId, documentKind }: EngineDocumentFilter,
): Promise<ReadonlyArray<EngineDocumentShardDigest>> {
  const response = await client.dispatch({
    method: "digestDocuments",
    options: {
      ...(containerId !== undefined ? { containerId } : {}),
      ...(documentKind !== undefined ? { documentKind } : {}),
    },
  });
  return response.kind === "documentDigests" ? response.shards : [];
}

/**
 * Every document that matches, however many there are, newest first. Only a
 * caller that states a `limit` gets a page, and then it knows that it has one.
 */
export async function listEngineAllDocuments(
  client: EngineClient,
  options: EngineDocumentFilter & {
    readonly limit?: number;
    readonly offset?: number;
  } = {},
  signal?: AbortSignal | undefined,
): Promise<DocumentSummary[]> {
  signal?.throwIfAborted();
  const { limit, offset, ...filter } = options;
  if (limit !== undefined || offset !== undefined) {
    const page = await listEngineDocumentPage(client, {
      ...filter,
      limit: limit ?? MAX_PAGE_SIZE,
      offset: offset ?? 0,
    });
    return page.rows;
  }
  const first = await listEngineDocumentPage(client, {
    ...filter,
    limit: MAX_PAGE_SIZE,
  });
  if (first.rows.length >= first.totalCount) return first.rows;
  // Pages cut by position lose a row that a write moves between two reads. A
  // document never leaves its shard, so pages of shards do not.
  signal?.throwIfAborted();
  const documents: DocumentSummary[] = [];
  for (const shards of pagesOfShards(await digestDocuments(client, filter))) {
    const { rowsById } = await readShards(client, filter, shards, signal);
    for (const row of rowsById.values()) documents.push(row);
  }
  return documents.sort(compareNewestFirst);
}

interface HeldShard {
  /** The fingerprint of `documents`, or null to read them again next time. */
  readonly content: string | null;
  readonly documents: DocumentSummary[];
}

async function readByShard(
  client: EngineClient,
  filter: EngineDocumentFilter,
  digests: ReadonlyArray<EngineDocumentShardDigest>,
): Promise<ReadonlyMap<string, HeldShard>> {
  const read = new Map<string, HeldShard>();
  for (const shards of pagesOfShards(digests)) {
    const { contents, rowsById } = await readShards(client, filter, shards);
    for (const [shard, content] of contents) {
      read.set(shard, { content, documents: [] });
    }
    for (const row of rowsById.values()) {
      read.get(shardOf(row.id))?.documents.push(row);
    }
  }
  return read;
}

export interface EngineDocumentList {
  /**
   * Every document that matches now, newest first. Reads only the shards that
   * changed since the last call, and returns the same array when none did.
   */
  read(): Promise<ReadonlyArray<DocumentSummary>>;
}

/** A complete list for a view that stays open while documents change. */
export function createEngineDocumentList(
  client: EngineClient,
  filter: Pick<EngineDocumentFilter, "containerId" | "documentKind"> = {},
): EngineDocumentList {
  let held: ReadonlyMap<string, HeldShard> = new Map();
  let documents: ReadonlyArray<DocumentSummary> = [];
  let last: Promise<unknown> = Promise.resolve();
  let next: Promise<ReadonlyArray<DocumentSummary>> | null = null;

  const read = async () => {
    const digests = await digestDocuments(client, filter);
    const changed = digests.filter(
      ({ content, shard }) => held.get(shard)?.content !== content,
    );
    if (changed.length === 0 && digests.length === held.size) return documents;

    // With the fingerprints that came with the rows: a shard can change again
    // between the first ones and its rows, and change back before the next.
    const read = await readByShard(client, filter, changed);
    const changedShards = new Set(changed.map(({ shard }) => shard));
    const nextHeld = new Map<string, HeldShard>();
    for (const { shard } of digests) {
      const now = changedShards.has(shard) ? read.get(shard) : held.get(shard);
      if (now) nextHeld.set(shard, now);
    }
    held = nextHeld;
    documents = Array.from(nextHeld.values())
      .flatMap((shard) => shard.documents)
      .sort(compareNewestFirst);
    return documents;
  };

  const startNext = () => {
    next = null;
    return read();
  };
  return {
    read() {
      // One read at a time: each one starts from what the last one held. Calls
      // that wait for the same turn share it, because it starts after them all.
      if (next === null) {
        next = last.then(startNext, startNext);
        last = next;
      }
      return next;
    },
  };
}

/** The fingerprints of each container's documents, by container ID. */
export async function digestEngineDocumentFolders(
  client: EngineClient,
): Promise<ReadonlyMap<string | null, EngineDocumentFolderDigest>> {
  const response = await client.dispatch({ method: "digestDocumentFolders" });
  return new Map(
    response.kind === "documentFolderDigests"
      ? response.folders.map((folder) => [folder.containerId, folder])
      : [],
  );
}
