import type {
  ContainerDocumentQueries,
  DocumentSummary,
  LocalProjectionSnapshot,
} from "@tearleads/client-sdk";

function areDocumentSummariesEqualForExplorerMerge(
  left: DocumentSummary,
  right: DocumentSummary,
) {
  return (
    left.title === right.title &&
    (left.accessStateHash ?? null) === (right.accessStateHash ?? null) &&
    left.containerId === right.containerId &&
    left.documentKind === right.documentKind &&
    (left.icon ?? null) === (right.icon ?? null) &&
    left.documentId === right.documentId
  );
}

export function mergeSingleDocumentSummaryList(
  currentDocumentSummaries: ReadonlyArray<DocumentSummary>,
  nextDocument: DocumentSummary,
): ReadonlyArray<DocumentSummary> {
  const existingDocumentIndex = currentDocumentSummaries.findIndex(
    (documentSummary) => documentSummary.id === nextDocument.id,
  );

  if (existingDocumentIndex < 0) {
    return [...currentDocumentSummaries, nextDocument];
  }

  const existingDocument = currentDocumentSummaries[existingDocumentIndex];
  if (!existingDocument) {
    return currentDocumentSummaries;
  }

  if (
    areDocumentSummariesEqualForExplorerMerge(existingDocument, nextDocument)
  ) {
    return currentDocumentSummaries;
  }

  const nextDocumentSummaries = [...currentDocumentSummaries];
  nextDocumentSummaries[existingDocumentIndex] = nextDocument;
  return nextDocumentSummaries;
}

// Fold a coalesced burst of tracked subscription deltas into the listed
// summaries. Like the immediate tracked path, it only updates documents already
// in the list (never appends) and returns the same array reference when nothing
// changed, so consumers re-render only on a real change.
export function applyTrackedDocumentSummaryUpdates(
  currentDocumentSummaries: ReadonlyArray<DocumentSummary>,
  updates: ReadonlyArray<DocumentSummary>,
): ReadonlyArray<DocumentSummary> {
  // `updates` can be every document of a large folder, so this looks up each
  // one once and copies the list at most once.
  const indexById = new Map(
    currentDocumentSummaries.map(({ id }, index) => [id, index]),
  );
  let nextDocumentSummaries: DocumentSummary[] | null = null;
  for (const nextDocument of updates) {
    const index = indexById.get(nextDocument.id);
    if (index === undefined) continue;
    const listed = (nextDocumentSummaries ?? currentDocumentSummaries)[index];
    if (
      !listed ||
      areDocumentSummariesEqualForExplorerMerge(listed, nextDocument)
    ) {
      continue;
    }
    nextDocumentSummaries ??= [...currentDocumentSummaries];
    nextDocumentSummaries[index] = nextDocument;
  }

  return nextDocumentSummaries ?? currentDocumentSummaries;
}

export function getRequestedDocumentIds(
  documentSummaries: ReadonlyArray<DocumentSummary>,
): ReadonlyArray<string> {
  return Array.from(
    new Set(
      documentSummaries.flatMap((documentSummary) =>
        documentSummary.documentId ? [documentSummary.documentId] : [],
      ),
    ),
  ).sort();
}

// A per-container membership signature, which the engine computes from the ids of
// all documents in the container. Used to bump the DESTRUCTIVE link projection
// (which clears sidebar rows to a loading state) only on genuine membership
// changes — discovery, move, delete, link — and never on a content-only summary
// update (title, sync badge), which leaves every id in place. Per-container (not
// one global string) so a change in one org's container can be told apart from
// another's — the sidebar must blank only the container that actually changed,
// not every expanded container. Documents without a container are under "".
export function getContainerMembershipSignatures(
  documentFolders: LocalProjectionSnapshot["documentFolders"],
): Map<string, string> {
  const signatures = new Map<string, string>();
  for (const [containerId, { members }] of documentFolders ?? []) {
    signatures.set(containerId ?? "", members);
  }
  return signatures;
}

// The container ids that should get a DESTRUCTIVE sidebar refresh between two
// membership snapshots. Reports a container that was ALREADY present and changed
// its id-set (real discovery / move / delete on screen) or one that DROPPED OUT,
// which lost its last document. Empty when only summary content changed (or
// nothing did), which keeps content-only reconciled deltas from blanking rows.
//
// `previous === null` marks the FIRST apply (mount or a view rotation): every
// present container is reported so the initial population runs once.
//
// A container that appears for the FIRST time (present in next, absent from a
// non-null previous) is deliberately NOT reported: it held no documents before,
// so there are no stale rows to clear, and its first ones arrive through the
// sidebar's own window loader. Reporting it would blank its child containers,
// which collapses a folder while a first sync fills it.
export function diffChangedContainerIds(
  previous: ReadonlyMap<string, string> | null,
  next: ReadonlyMap<string, string>,
): string[] {
  if (previous === null) {
    return Array.from(next.keys());
  }
  const changed: string[] = [];
  for (const [containerId, signature] of next) {
    // Only containers already present whose id-set actually changed. A single get
    // suffices: values are always strings, so `undefined` means the key is absent
    // from `previous` — an additive first appearance we intentionally skip.
    const previousSignature = previous.get(containerId);
    if (previousSignature !== undefined && previousSignature !== signature) {
      changed.push(containerId);
    }
  }
  for (const containerId of previous.keys()) {
    if (!next.has(containerId)) {
      changed.push(containerId);
    }
  }
  return changed;
}

export function areLinkedContainerIdMapsEqual(
  left: ReadonlyMap<string, ReadonlyArray<string>>,
  right: ReadonlyMap<string, ReadonlyArray<string>>,
): boolean {
  if (left.size !== right.size) {
    return false;
  }

  for (const [documentId, leftContainerIds] of left) {
    const rightContainerIds = right.get(documentId);
    if (
      !rightContainerIds ||
      leftContainerIds.length !== rightContainerIds.length
    ) {
      return false;
    }

    if (
      leftContainerIds.some(
        (containerId, index) => containerId !== rightContainerIds[index],
      )
    ) {
      return false;
    }
  }

  return true;
}

export type ExplorerRouteDocumentSummaryResult =
  | { status: "deferred" }
  | { status: "pending" }
  | { status: "rejected" }
  | { documentSummary: DocumentSummary; status: "loaded" };

export async function loadExplorerRouteSummary(input: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  documentQueries: ContainerDocumentQueries;
  localId: string;
  orphanedRoute: boolean;
  currentOrganizationId: string | null;
}): Promise<ExplorerRouteDocumentSummaryResult> {
  const { documentQueries, localId } = input;
  if (!input.orphanedRoute) {
    const identity = await documentQueries.loadDocumentSummary(localId);
    if (identity?.containerId === null) return { status: "rejected" };
    const documentSummary = await documentQueries.loadDocumentSummary(localId, {
      requireHydrated: true,
    });
    if (!documentSummary) return { status: "pending" };
    if (documentSummary.containerId === null) return { status: "rejected" };
    return { status: "loaded", documentSummary };
  }
  const accessibleScope = input.accessibleOrganizationIds
    ? { accessibleOrganizationIds: input.accessibleOrganizationIds }
    : {};
  const identity = await documentQueries.loadOrphanedDocumentSummary({
    currentOrganizationId: input.currentOrganizationId,
    ...accessibleScope,
    localId,
  });
  if (!identity) {
    const unscoped = await documentQueries.loadDocumentSummary(localId);
    return { status: unscoped ? "rejected" : "pending" };
  }
  const documentSummary = await documentQueries.loadOrphanedDocumentSummary({
    currentOrganizationId: input.currentOrganizationId,
    ...accessibleScope,
    localId,
    requireHydrated: true,
  });
  if (!documentSummary) return { status: "pending" };
  return { status: "loaded", documentSummary };
}
