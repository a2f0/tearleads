import { CONTACTS_CONTAINER_NAME } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
  ContainerNode,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { useEffect, useMemo, useState } from "react";
import { explorerDocumentQueryContainerId } from "../../../../stores/explorer/orphanedDocuments";
import { useStableOrganizationIds } from "../../../../stores/sync-queues/useRecoverySummary";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";
import { useSettledRevision } from "../../../../utils/useSettledRevision";

export function getNextExplorerItemSort(
  currentSort: ContainerItemSort,
  key: ContainerItemSortKey,
): ContainerItemSort {
  if (currentSort.key === key) {
    return {
      direction: currentSort.direction === "asc" ? "desc" : "asc",
      key,
    };
  }

  return {
    direction: key === "name" || key === "type" ? "asc" : "desc",
    key,
  };
}

interface ContainerItemWindowState {
  error: string | null;
  isLoading: boolean;
  // The container the current rows/totalCount were fetched for (also set on a
  // failed fetch, so the error renders instead of a stuck loading row). While it
  // differs from the selected container the state is treated as not-yet-loaded.
  loadedContainerId: string | null;
  offset: number;
  rows: ReadonlyArray<ContainerItemRow>;
  totalCount: number;
}

const EMPTY_CONTAINER_ITEM_WINDOW_STATE: ContainerItemWindowState = {
  error: null,
  isLoading: false,
  loadedContainerId: null,
  offset: 0,
  rows: [],
  totalCount: 0,
};

// Refetches for a container that already resolved (sync convergence, list
// revision bumps, viewport-driven limit changes) must not flash the loading
// row over settled content — an empty container would otherwise flicker
// between "No items." and "Loading..." on every convergence event. Loading is
// only surfaced before the container's first result, or while a refetch runs
// for a served window that holds no rows although the container has items (a
// window past the end of a list that shrank).
function getContainerItemWindowView(
  state: ContainerItemWindowState,
  enabled: boolean,
  selectedContainerId: string,
) {
  const hasLoadedSelectedContainer =
    enabled && state.loadedContainerId === selectedContainerId;

  return {
    error: state.error,
    isLoading: enabled
      ? !hasLoadedSelectedContainer || (state.isLoading && state.totalCount > 0)
      : false,
    offset: state.offset,
    rows: hasLoadedSelectedContainer
      ? state.rows
      : EMPTY_CONTAINER_ITEM_WINDOW_STATE.rows,
    totalCount: hasLoadedSelectedContainer ? state.totalCount : 0,
  };
}

// A refetch for the already-loaded container keeps the settled rows/count on
// screen (stale-while-revalidate); only a container switch resets the window.
// It keeps a previous failure too, until a load succeeds: the detail pane
// reports that failure in a status line above the list, so clearing it when a
// request starts would resize the scroll frame, re-derive the window limit, and
// turn a persistent failure into a refetch loop that flashes the line.
function startContainerItemWindowLoad(
  current: ContainerItemWindowState,
  containerId: string,
): ContainerItemWindowState {
  return current.loadedContainerId === containerId
    ? { ...current, isLoading: true }
    : { ...EMPTY_CONTAINER_ITEM_WINDOW_STATE, isLoading: true };
}

function failContainerItemWindowLoad(
  current: ContainerItemWindowState,
  containerId: string,
  error: unknown,
): ContainerItemWindowState {
  return {
    ...current,
    error: unknownErrorMessage(error),
    isLoading: false,
    loadedContainerId: containerId,
  };
}

interface ExplorerContainerItemWindowParams {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  // The current visible container nodes; used to detect child-tree changes and
  // mirror visible Contacts slots before user slots finish loading.
  containerNodes: ReadonlyArray<ContainerNode>;
  currentOrganizationId: string | null | undefined;
  documentListRevision: number;
  documentQueries: ContainerDocumentQueries;
  enabled: boolean;
  limit: number;
  offset: number;
  selectedNode: ContainerNode;
  sort: ContainerItemSort;
  visibleSystemSlots: ReadonlySet<NonNullable<ContainerNode["systemSlot"]>>;
}

function serializeVisibleSlots(
  visibleSystemSlots: ReadonlySet<string>,
  containerNodes: ReadonlyArray<ContainerNode>,
  selectedNode: Pick<ContainerNode, "id" | "organizationId">,
  currentOrganizationId: string | null | undefined,
): string {
  const slots = new Set(visibleSystemSlots);
  const { organizationId } = selectedNode;
  if (organizationId) {
    if (currentOrganizationId && organizationId !== currentOrganizationId) {
      slots.delete(deriveOrganizationTrashSystemSlot(currentOrganizationId));
    }
    slots.add(deriveOrganizationTrashSystemSlot(organizationId));
  }
  // Mirror getVisibleExplorerNodes before user system slots resolve so root
  // listings do not hide Contacts while the sidebar tree already shows it.
  if (visibleSystemSlots.size === 0) {
    for (const node of containerNodes) {
      if (
        node.parentId === selectedNode.id &&
        node.systemSlot &&
        node.name === CONTACTS_CONTAINER_NAME
      ) {
        slots.add(node.systemSlot);
      }
    }
  }
  return Array.from(slots).sort().join("\u0000");
}

function buildContainerItemWindowQuery(params: {
  accessibleOrganizationIds: ReadonlyArray<string> | undefined;
  containerId: string;
  currentOrganizationId: string | null | undefined;
  limit: number;
  offset: number;
  serializedSystemSlots: string;
  sortDirection: ContainerItemSort["direction"];
  sortKey: ContainerItemSort["key"];
}) {
  return {
    ...(params.accessibleOrganizationIds
      ? { accessibleOrganizationIds: params.accessibleOrganizationIds }
      : {}),
    containerId: explorerDocumentQueryContainerId(params.containerId),
    currentOrganizationId: params.currentOrganizationId,
    limit: params.limit,
    offset: params.offset,
    sort: { direction: params.sortDirection, key: params.sortKey },
    visibleForeignSystemContainerNames: [CONTACTS_CONTAINER_NAME],
    visibleSystemSlots: params.serializedSystemSlots
      ? params.serializedSystemSlots.split("\u0000")
      : [],
  };
}

function getChildContainerSignature(
  containerNodes: ReadonlyArray<ContainerNode>,
  selectedNodeId: string,
): string {
  return containerNodes
    .filter((node) => node.parentId === selectedNodeId)
    .map((node) => `${node.id} ${node.name} ${node.syncState.status}`)
    .join("|");
}

function buildLoadedWindowState(
  containerId: string,
  offset: number,
  window: { rows: ReadonlyArray<ContainerItemRow>; totalCount: number },
): ContainerItemWindowState {
  return {
    error: null,
    isLoading: false,
    loadedContainerId: containerId,
    offset,
    rows: window.rows,
    totalCount: window.totalCount,
  };
}

export function useExplorerContainerItemWindow(
  params: ExplorerContainerItemWindowParams,
) {
  const {
    containerNodes,
    documentListRevision,
    documentQueries,
    enabled,
    limit,
    offset,
    selectedNode,
    sort,
  } = params;
  const [state, setState] = useState<ContainerItemWindowState>(
    EMPTY_CONTAINER_ITEM_WINDOW_STATE,
  );
  const settledDocumentListRevision = useSettledRevision(
    documentListRevision,
    state.isLoading,
  );
  const serializedSystemSlots = serializeVisibleSlots(
    params.visibleSystemSlots,
    containerNodes,
    selectedNode,
    params.currentOrganizationId,
  );
  const childContainerSignature = useMemo(
    () => getChildContainerSignature(containerNodes, selectedNode.id),
    [containerNodes, selectedNode.id],
  );
  const stableAccessibleIds = useStableOrganizationIds(
    params.accessibleOrganizationIds,
  );
  const { direction: sortDirection, key: sortKey } = sort;

  useEffect(() => {
    if (!enabled) {
      setState(EMPTY_CONTAINER_ITEM_WINDOW_STATE);
      return;
    }

    const containerId = selectedNode.id;
    let cancelled = false;
    setState((current) => startContainerItemWindowLoad(current, containerId));

    void documentQueries
      .listContainerItemWindow(
        buildContainerItemWindowQuery({
          accessibleOrganizationIds: stableAccessibleIds,
          containerId,
          currentOrganizationId: params.currentOrganizationId,
          limit,
          offset,
          serializedSystemSlots,
          sortDirection,
          sortKey,
        }),
      )
      .then(
        (window) => {
          if (!cancelled) {
            setState(buildLoadedWindowState(containerId, offset, window));
          }
        },
        (error: unknown) => {
          if (!cancelled) {
            setState((current) =>
              failContainerItemWindowLoad(current, containerId, error),
            );
          }
        },
      );

    return () => {
      cancelled = true;
    };
  }, [
    stableAccessibleIds,
    childContainerSignature,
    params.currentOrganizationId,
    settledDocumentListRevision,
    documentQueries,
    enabled,
    limit,
    offset,
    selectedNode.id,
    sortDirection,
    sortKey,
    serializedSystemSlots,
  ]);

  return getContainerItemWindowView(state, enabled, selectedNode.id);
}
