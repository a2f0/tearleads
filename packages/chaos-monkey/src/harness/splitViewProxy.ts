import type {
  Exchange,
  ObservedRequest,
} from "@tearleads/bob-and-alice/harness/transport";

export interface BatchProjectionResponseWire {
  readonly results: readonly { readonly [key: string]: unknown }[];
  readonly bundles: Readonly<Record<string, unknown>>;
  readonly omittedBundles: readonly string[];
  readonly policyEvidenceByOrganization: Readonly<Record<string, unknown>>;
}

export function isObjectRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function field(value: unknown, key: string): unknown {
  return isObjectRecord(value) ? Reflect.get(value, key) : undefined;
}

export function isBatchProjectionResponse(
  value: unknown,
): value is BatchProjectionResponseWire {
  return (
    isObjectRecord(value) &&
    Array.isArray(field(value, "results")) &&
    isObjectRecord(field(value, "bundles")) &&
    Array.isArray(field(value, "omittedBundles")) &&
    isObjectRecord(field(value, "policyEvidenceByOrganization"))
  );
}

export function isDocumentSyncPath(documentId: string) {
  return (request: ObservedRequest): boolean =>
    request.method === "POST" &&
    request.path === `/documents/${documentId}/sync`;
}

export function isBatchPullPath(request: ObservedRequest): boolean {
  return request.method === "POST" && request.path === "/documents/pulls/query";
}

export function isDocProjectionPath(request: ObservedRequest): boolean {
  return (
    request.method === "POST" &&
    request.path === "/documents/writer-projections/query"
  );
}

export function isContainerProjectionPath(request: ObservedRequest): boolean {
  return (
    request.method === "POST" &&
    request.path === "/containers/writer-projections/query"
  );
}

export function isContainerProjectionWithMeta(
  request: ObservedRequest,
): boolean {
  return (
    isContainerProjectionPath(request) &&
    field(request.body, "includeMetadataDocument") === true
  );
}

export function isContainerProjectionWithoutMeta(
  request: ObservedRequest,
): boolean {
  return (
    isContainerProjectionPath(request) &&
    field(request.body, "includeMetadataDocument") !== true
  );
}

function addUpdateIdsFromSyncBody(body: unknown, into: Set<string>): void {
  const updates = field(body, "updates");
  if (!Array.isArray(updates)) return;
  for (const update of updates) {
    const id = field(update, "id");
    if (typeof id === "string") into.add(id);
  }
}

/**
 * `body` with its entry for `documentId` under `key` rewritten, or `body`
 * itself when it has no such entry.
 */
export function rewriteBatchEntry(
  body: unknown,
  key: "items" | "results",
  documentId: string,
  rewrite: (entry: Record<string, unknown>) => Record<string, unknown>,
): unknown {
  const entries = field(body, key);
  if (!isObjectRecord(body) || !Array.isArray(entries)) return body;
  let matched = false;
  const rewritten = entries.map((entry) => {
    if (!isObjectRecord(entry) || field(entry, "documentId") !== documentId) {
      return entry;
    }
    matched = true;
    return rewrite(entry);
  });
  return matched ? { ...body, [key]: rewritten } : body;
}

/** Collects every update ID observed for `documentId` across single and batch pulls. */
export function observedDocumentUpdateIds(
  history: readonly Exchange[],
  documentId: string,
): Set<string> {
  const ids = new Set<string>();
  for (const exchange of history) {
    if (exchange.path === `/documents/${documentId}/sync`) {
      addUpdateIdsFromSyncBody(exchange.responseBody, ids);
    }
    if (exchange.path === "/documents/pulls/query") {
      const results = field(exchange.responseBody, "results");
      if (!Array.isArray(results)) continue;
      for (const item of results) {
        if (field(item, "documentId") === documentId) {
          addUpdateIdsFromSyncBody(field(item, "sync"), ids);
        }
      }
    }
  }
  return ids;
}

export function omitUpdatesFromSyncResponse(
  body: Record<string, unknown>,
  allowedIds: ReadonlySet<string>,
  onWithheld: () => void,
): Record<string, unknown> {
  const updates = field(body, "updates");
  const pullPage = field(body, "pullPage");
  if (!Array.isArray(updates) || !isObjectRecord(pullPage)) return body;
  const acceptedRaw = field(body, "acceptedOutgoingUpdateIds");
  const accepted = new Set<string>(
    Array.isArray(acceptedRaw)
      ? acceptedRaw.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
  );
  const kept = updates.filter((update) => {
    const id = field(update, "id");
    return typeof id === "string" && (allowedIds.has(id) || accepted.has(id));
  });
  if (kept.length === updates.length) return body;
  onWithheld();
  const lastId = field(kept.at(-1), "id");
  return {
    ...body,
    updates: kept,
    pullPage: {
      hasMore: false,
      nextCursor: null,
      throughUpdateId: typeof lastId === "string" ? lastId : null,
      throughUpdateCount: kept.length,
    },
  };
}

export function omitUpdatesFromBatchPullResponse(
  body: unknown,
  documentId: string,
  allowedIds: ReadonlySet<string>,
  onWithheld: () => void,
): unknown {
  const rawResults = field(body, "results");
  if (!isObjectRecord(body) || !Array.isArray(rawResults)) return body;
  let changed = false;
  const results = rawResults.map((item) => {
    const sync = field(item, "sync");
    if (
      !isObjectRecord(item) ||
      field(item, "documentId") !== documentId ||
      !isObjectRecord(sync)
    ) {
      return item;
    }
    const rewritten = omitUpdatesFromSyncResponse(sync, allowedIds, () => {
      changed = true;
      onWithheld();
    });
    return { ...item, sync: rewritten };
  });
  return changed ? { ...body, results } : body;
}

function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    into.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, into);
    return;
  }
  if (isObjectRecord(value)) {
    for (const entry of Object.values(value)) collectStrings(entry, into);
  }
}

/**
 * Replaces one item in a live batch writer-projection response with a captured
 * older item, pruning unreferenced manifest bundles so the rewritten wire
 * payload still passes schema validation and reaches the client verifier.
 */
export function substituteBatchProjectionItem(
  live: unknown,
  captured: BatchProjectionResponseWire,
  idField: "containerId" | "documentId",
  targetId: string,
  options?: { readonly omitMetadataDocument?: boolean },
): unknown {
  if (!isBatchProjectionResponse(live)) return live;
  const rawCapturedResult = captured.results.find(
    (item) => item[idField] === targetId,
  );
  if (!rawCapturedResult) return live;
  const capturedResult = options?.omitMetadataDocument
    ? (() => {
        const {
          metadataDocument: _meta,
          metadataDocumentFailure: _metaFailure,
          ...rest
        } = rawCapturedResult;
        return rest;
      })()
    : rawCapturedResult;
  let replaced = false;
  const results = live.results.map((item) => {
    if (item[idField] !== targetId) return item;
    replaced = true;
    return capturedResult;
  });
  if (!replaced) return live;
  const cited = new Set<string>();
  collectStrings(results, cited);
  const allBundles: Record<string, unknown> = {
    ...live.bundles,
    ...captured.bundles,
  };
  const bundles: Record<string, unknown> = {};
  for (const [hash, bundle] of Object.entries(allBundles)) {
    if (cited.has(hash)) bundles[hash] = bundle;
  }
  const omittedBundles = live.omittedBundles.filter(
    (hash) => cited.has(hash) && !(hash in bundles),
  );
  return {
    ...live,
    bundles,
    omittedBundles,
    policyEvidenceByOrganization: {
      ...live.policyEvidenceByOrganization,
      ...captured.policyEvidenceByOrganization,
    },
    results,
  };
}
