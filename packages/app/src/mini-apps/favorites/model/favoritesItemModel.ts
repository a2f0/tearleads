import {
  type ContainerDocumentObjectSyncState,
  type ContainerItemRow,
  type ContainerItemSort,
  type ContainerNode,
  createContainerDocumentObjectSyncState,
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
} from "@tearleads/client-sdk";
import type { FavoriteRecord } from "../../../stores/favorites/favoritesModel";
import { getSharedContainerItemTypeLabel } from "../../shared/explorer-items/itemLabels";
import { getSharedItemDisplayName } from "../../shared/explorer-items/itemVisual";

export type FavoriteDocumentRow = Extract<
  ContainerItemRow,
  { itemKind: "document" }
>;
export type FavoriteContainerRow = Extract<
  ContainerItemRow,
  { itemKind: "container" }
>;

export interface FavoriteDisplayNameContext {
  readonly currentSelfContactLocalId: string | null | undefined;
  readonly currentSigningFingerprint: string | null | undefined;
  readonly currentUserId: string | null | undefined;
}

const HIDDEN_FAVORITE_DOCUMENT_KINDS = new Set<string>([
  "organization_profile",
]);

export function isHiddenFavoriteDocumentKind(
  documentKind: string | null | undefined,
): boolean {
  return (
    typeof documentKind === "string" &&
    HIDDEN_FAVORITE_DOCUMENT_KINDS.has(documentKind)
  );
}

export function getFavoriteItemRowKey(row: ContainerItemRow): string {
  return row.itemKind === "container"
    ? `container:${row.id}`
    : `document:${row.localId}`;
}

function containerNodeToFavoriteRow(node: ContainerNode): FavoriteContainerRow {
  return {
    createdAt: node.createdAt ?? null,
    icon: node.icon ?? null,
    id: node.id,
    itemKind: "container",
    name: node.name,
    syncState: node.syncState,
    updatedAt: node.updatedAt ?? null,
  };
}

export function documentSummaryToFavoriteRow(input: {
  readonly containerId: string | null;
  readonly summary: DocumentSummary;
  readonly syncState: ContainerDocumentObjectSyncState | null;
}): FavoriteDocumentRow {
  const { containerId, summary, syncState } = input;
  const updatedAt = summary.updatedAt.length > 0 ? summary.updatedAt : null;

  return {
    // Favorites reads its avatars by opening the listed documents.
    avatar: null,
    containerId,
    createdAt: summary.createdAt ?? null,
    documentId: summary.documentId,
    documentKind: summary.documentKind ?? DEFAULT_DOCUMENT_KIND,
    icon: summary.icon ?? null,
    itemKind: "document",
    localId: summary.id,
    name: summary.title,
    syncState:
      syncState ??
      createContainerDocumentObjectSyncState({
        localOnly: summary.documentId === null,
      }),
    updatedAt,
  };
}

export function resolveFavoriteItemRows(params: {
  readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
  readonly favorites: ReadonlyArray<FavoriteRecord>;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
}): ReadonlyArray<ContainerItemRow> {
  const rows: ContainerItemRow[] = [];
  const seenKeys = new Set<string>();

  for (const favorite of params.favorites) {
    if (favorite.kind === "container") {
      const node = params.nodesById.get(favorite.id);
      if (!node) {
        continue;
      }
      const key = `container:${node.id}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      rows.push(containerNodeToFavoriteRow(node));
      continue;
    }

    const docRow = params.documentsByLocalId.get(favorite.id);
    if (!docRow) {
      continue;
    }
    const key = `document:${docRow.localId}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    rows.push(docRow);
  }

  return rows;
}

function compareCaseInsensitive(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function compareStringExact(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function getRowId(row: ContainerItemRow): string {
  return row.itemKind === "container" ? row.id : row.localId;
}

function getRowKindRank(row: ContainerItemRow): number {
  return row.itemKind === "container" ? 0 : 1;
}

function compareNullableTimestamp(
  left: string | null,
  right: string | null,
  directionFactor: number,
): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return compareStringExact(left, right) * directionFactor;
}

/**
 * Sorts favorite rows using the same ordering Explorer's SQL query applies:
 * name (folders first, then documents), type, date created, or date modified.
 */
export function sortFavoriteItemRows(
  rows: ReadonlyArray<ContainerItemRow>,
  sort: ContainerItemSort,
  displayNameContext: FavoriteDisplayNameContext,
): ReadonlyArray<ContainerItemRow> {
  if (rows.length <= 1) {
    return rows;
  }

  const directionFactor = sort.direction === "desc" ? -1 : 1;
  const decorated = rows.map((row) => ({
    id: getRowId(row),
    kindRank: getRowKindRank(row),
    name: getSharedItemDisplayName({ ...displayNameContext, row }),
    row,
    typeLabel: getSharedContainerItemTypeLabel(row),
  }));

  decorated.sort((left, right) => {
    if (sort.key === "type") {
      return (
        compareCaseInsensitive(left.typeLabel, right.typeLabel) *
          directionFactor ||
        compareCaseInsensitive(left.name, right.name) ||
        left.kindRank - right.kindRank ||
        compareStringExact(left.id, right.id)
      );
    }

    if (sort.key === "created") {
      return (
        compareNullableTimestamp(
          left.row.createdAt,
          right.row.createdAt,
          directionFactor,
        ) ||
        compareCaseInsensitive(left.name, right.name) ||
        compareStringExact(left.id, right.id)
      );
    }

    if (sort.key === "modified") {
      return (
        compareNullableTimestamp(
          left.row.updatedAt,
          right.row.updatedAt,
          directionFactor,
        ) ||
        compareCaseInsensitive(left.name, right.name) ||
        compareStringExact(left.id, right.id)
      );
    }

    return (
      left.kindRank - right.kindRank ||
      compareCaseInsensitive(left.name, right.name) * directionFactor ||
      compareCaseInsensitive(left.typeLabel, right.typeLabel) ||
      compareStringExact(left.id, right.id)
    );
  });

  return decorated.map((entry) => entry.row);
}
