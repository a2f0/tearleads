import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EXPLORER_ORPHANED_DOCUMENTS_ID,
  explorerDocumentRouteContainerId,
  isExplorerDocumentContainerSelection,
  isExplorerOrphanedDocumentsId,
} from "../../../stores/explorer/orphanedDocuments";
import { getDocumentByLocalId } from "../model/documentSummaries";

interface LastSelectedContainer {
  /** Not yet on the server, as a recovered device's bootstrap copy is. */
  readonly deviceLocal: boolean;
  readonly id: string;
  readonly systemSlot: string | null;
}

/**
 * Recovery may first move the device's local copy under the remote root, which
 * gives it the remote organization, before the identity's own copy replaces
 * it; so a container seen device-local stays device-local for its id.
 */
function lastSelectedContainer(
  node: ContainerNode,
  previous: LastSelectedContainer | null,
): LastSelectedContainer {
  return {
    deviceLocal:
      node.organizationId === "" ||
      node.syncState.status === "local-only" ||
      (previous?.id === node.id && previous.deviceLocal),
    id: node.id,
    systemSlot: node.systemSlot ?? null,
  };
}

interface PendingSelectedDocument {
  containerId: string;
  id: string;
}

export interface ExplorerDefaultSelectionPreference {
  readonly preferredOrganizationId?: string | null | undefined;
  readonly preferredRootContainerId?: string | null | undefined;
}

type ExplorerSelectionTarget =
  | { readonly id: string | null; readonly status: "default" }
  | { readonly id: string; readonly status: "explicit" };

function isSelectableRootNode(node: ContainerNode): boolean {
  return (
    node.parentId === null &&
    !node.systemSlot &&
    !isExplorerOrphanedDocumentsId(node.id)
  );
}

interface ResolvedDefaultSelectionPreference {
  readonly preferredOrganizationId: string | null;
  readonly preferredRootContainerId: string | null;
}

function getDefaultSelectedNode(
  nodes: ReadonlyArray<ContainerNode>,
  preference: ResolvedDefaultSelectionPreference,
): ContainerNode | undefined {
  const { preferredOrganizationId, preferredRootContainerId } = preference;
  const preferredRoot = preferredRootContainerId
    ? nodes.find(
        (node) =>
          isSelectableRootNode(node) && node.id === preferredRootContainerId,
      )
    : undefined;
  if (
    preferredRoot &&
    (!preferredOrganizationId ||
      preferredRoot.organizationId === preferredOrganizationId)
  ) {
    return preferredRoot;
  }

  const preferredOrgRoot = preferredOrganizationId
    ? nodes.find(
        (node) =>
          isSelectableRootNode(node) &&
          node.organizationId === preferredOrganizationId,
      )
    : undefined;

  return (
    preferredOrgRoot ??
    preferredRoot ??
    nodes.find(isSelectableRootNode) ??
    nodes.find((node) => node.parentId === null) ??
    nodes[0]
  );
}

/**
 * The slot of a vanished device-local system container selection. A recovered
 * device replaces its locally created Contacts or Trash, which is not yet on
 * the server, with the identity's existing one under a new id (#2393); the
 * selection follows it rather than falling back to the root. Switching
 * organizations still resets to the root.
 */
function getVanishedLocalSystemSlot(
  selectedId: string | null,
  vanished: LastSelectedContainer | null,
): string | null {
  return vanished?.systemSlot &&
    vanished.deviceLocal &&
    vanished.id === selectedId
    ? vanished.systemSlot
    : null;
}

/**
 * The replacement when exactly one node has the slot. The tree can reload
 * through an empty or root-only state before the replacement arrives, so a
 * missing slot keeps waiting, while an ambiguous one stops following.
 */
function findSystemSlotReplacement(
  nodes: ReadonlyArray<ContainerNode>,
  systemSlot: string,
): ContainerNode | "ambiguous" | undefined {
  const candidates = nodes.filter((node) => node.systemSlot === systemSlot);
  return candidates.length > 1 ? "ambiguous" : candidates[0];
}

interface ContainerSelectionResolution {
  /** The slot still awaiting its replacement after this pass. */
  readonly followedSlot: string | null;
  /** The next selection target, or undefined to keep the current selection. */
  readonly nextSelection?: ExplorerSelectionTarget;
}

/** Follow a vanished selection's slot, keep an explicit choice, or pick the active org's root. */
function resolveContainerSelection(input: {
  readonly followedSlot: string | null;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly preferredOrganizationId: string | null;
  readonly preferredRootContainerId: string | null;
  readonly selection: ExplorerSelectionTarget;
  readonly selectionMissing: boolean;
  readonly vanished: LastSelectedContainer | null;
}): ContainerSelectionResolution {
  const slot =
    input.followedSlot ??
    (input.selectionMissing
      ? getVanishedLocalSystemSlot(input.selection.id, input.vanished)
      : null);
  const replacement =
    slot === null ? undefined : findSystemSlotReplacement(input.nodes, slot);
  if (replacement !== undefined && replacement !== "ambiguous") {
    return replacement.id === input.selection.id &&
      input.selection.status === "explicit"
      ? { followedSlot: null }
      : {
          followedSlot: null,
          nextSelection: { id: replacement.id, status: "explicit" },
        };
  }
  const followedSlot = replacement === "ambiguous" ? null : slot;
  if (input.selectionMissing || input.selection.status === "default") {
    const defaultId =
      getDefaultSelectedNode(input.nodes, {
        preferredOrganizationId: input.preferredOrganizationId,
        preferredRootContainerId: input.preferredRootContainerId,
      })?.id ?? null;
    return defaultId === input.selection.id &&
      input.selection.status === "default"
      ? { followedSlot }
      : { followedSlot, nextSelection: { id: defaultId, status: "default" } };
  }
  return { followedSlot };
}

function getSelectedDocumentActiveContainerId(
  document: DocumentSummary,
  nodes: ReadonlyArray<ContainerNode>,
): string | undefined {
  if (document.containerId !== null) {
    return explorerDocumentRouteContainerId(document.containerId);
  }

  return nodes.some((node) => node.id === EXPLORER_ORPHANED_DOCUMENTS_ID)
    ? EXPLORER_ORPHANED_DOCUMENTS_ID
    : undefined;
}

function isPendingDocumentResolved(
  pending: PendingSelectedDocument | null,
  selectedId: string | null,
  selectedDocument: DocumentSummary | undefined,
): boolean {
  return (
    pending !== null &&
    pending.id === selectedId &&
    selectedDocument !== undefined &&
    isExplorerDocumentContainerSelection(
      pending.containerId,
      selectedDocument.containerId,
    )
  );
}

function reconcileExplorerSelection(input: {
  readonly documentSummaries: ReadonlyArray<DocumentSummary>;
  readonly followedSlot: string | null;
  readonly lastContainer: LastSelectedContainer | null;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly pendingSelectedDocument: PendingSelectedDocument | null;
  readonly preferredOrganizationId: string | null;
  readonly preferredRootContainerId: string | null;
  readonly selectedId: string | null;
  readonly selectionStatus: "default" | "explicit";
}): {
  readonly clearPendingDocument: boolean;
  readonly followedSlot: string | null;
  readonly lastContainer: LastSelectedContainer | null;
  readonly nextSelection?: ExplorerSelectionTarget;
} {
  if (input.nodes.length === 0) {
    return {
      clearPendingDocument: false,
      followedSlot:
        input.followedSlot ??
        getVanishedLocalSystemSlot(input.selectedId, input.lastContainer),
      lastContainer: input.lastContainer,
      ...(input.selectedId !== null || input.selectionStatus !== "default"
        ? { nextSelection: { id: null, status: "default" } as const }
        : {}),
    };
  }

  const selectedNode = input.nodes.find((node) => node.id === input.selectedId);
  const lastContainer = selectedNode
    ? lastSelectedContainer(selectedNode, input.lastContainer)
    : input.lastContainer;
  const selectedDocument =
    input.selectedId !== null
      ? getDocumentByLocalId(input.documentSummaries, input.selectedId)
      : undefined;
  const selection: ExplorerSelectionTarget =
    input.selectionStatus === "explicit" && input.selectedId !== null
      ? { id: input.selectedId, status: "explicit" }
      : { id: input.selectedId, status: "default" };
  const resolution = resolveContainerSelection({
    followedSlot: input.followedSlot,
    nodes: input.nodes,
    preferredOrganizationId: input.preferredOrganizationId,
    preferredRootContainerId: input.preferredRootContainerId,
    selection,
    selectionMissing:
      !input.selectedId ||
      (!selectedNode &&
        !selectedDocument &&
        input.pendingSelectedDocument?.id !== input.selectedId),
    vanished: lastContainer,
  });

  return {
    clearPendingDocument: isPendingDocumentResolved(
      input.pendingSelectedDocument,
      input.selectedId,
      selectedDocument,
    ),
    followedSlot: resolution.followedSlot,
    lastContainer,
    ...(resolution.nextSelection !== undefined
      ? { nextSelection: resolution.nextSelection }
      : {}),
  };
}

function useExplorerSelectedId(
  nodes: ReadonlyArray<ContainerNode>,
  documentSummaries: ReadonlyArray<DocumentSummary>,
  preferredRootContainerId: string | null,
  preferredOrganizationId: string | null,
) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectionStatus, setSelectionStatus] = useState<
    "default" | "explicit"
  >("default");
  const [pendingSelectedDocument, setPendingSelectedDocument] =
    useState<PendingSelectedDocument | null>(null);
  const selectedContainer = useRef<LastSelectedContainer | null>(null);
  // A vanished selection's slot that is still awaiting its replacement. Any
  // explicit selection abandons it.
  const followedSystemSlot = useRef<string | null>(null);

  const selectTarget = useCallback((nextSelection: ExplorerSelectionTarget) => {
    setPendingSelectedDocument(null);
    setSelectedId(nextSelection.id);
    setSelectionStatus(nextSelection.status);
  }, []);

  const chooseItem = useCallback(
    (id: string | null) => {
      followedSystemSlot.current = null;
      selectTarget(
        id === null
          ? { id: null, status: "default" }
          : { id, status: "explicit" },
      );
    },
    [selectTarget],
  );

  const selectDocument = useCallback((id: string, containerId: string) => {
    followedSystemSlot.current = null;
    setPendingSelectedDocument({ containerId, id });
    setSelectedId(id);
    setSelectionStatus("explicit");
  }, []);

  useEffect(() => {
    const result = reconcileExplorerSelection({
      documentSummaries,
      followedSlot: followedSystemSlot.current,
      lastContainer: selectedContainer.current,
      nodes,
      pendingSelectedDocument,
      preferredOrganizationId,
      preferredRootContainerId,
      selectedId,
      selectionStatus,
    });
    selectedContainer.current = result.lastContainer;
    followedSystemSlot.current = result.followedSlot;
    if (result.clearPendingDocument) {
      setPendingSelectedDocument(null);
    }
    if (result.nextSelection !== undefined) {
      selectTarget(result.nextSelection);
    }
  }, [
    documentSummaries,
    nodes,
    pendingSelectedDocument,
    preferredOrganizationId,
    preferredRootContainerId,
    selectTarget,
    selectedId,
    selectionStatus,
  ]);

  return {
    pendingSelectedDocument,
    selectDocument,
    selectedId,
    setSelectedId: chooseItem,
  };
}

function useExplorerCollapsedIds(nodes: ReadonlyArray<ContainerNode>) {
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    setCollapsedIds((currentIds) => {
      const validIds = new Set(nodes.map((node) => node.id));
      let changed = false;
      const nextIds = new Set<string>();

      for (const id of currentIds) {
        if (validIds.has(id)) {
          nextIds.add(id);
        } else {
          changed = true;
        }
      }

      return changed ? nextIds : currentIds;
    });
  }, [nodes]);

  const toggleCollapsed = useCallback((nodeId: string) => {
    setCollapsedIds((currentIds) => {
      const nextIds = new Set(currentIds);
      if (nextIds.has(nodeId)) {
        nextIds.delete(nodeId);
      } else {
        nextIds.add(nodeId);
      }
      return nextIds;
    });
  }, []);

  const expandNode = useCallback((nodeId: string) => {
    setCollapsedIds((currentIds) => {
      if (!currentIds.has(nodeId)) {
        return currentIds;
      }

      const nextIds = new Set(currentIds);
      nextIds.delete(nodeId);
      return nextIds;
    });
  }, []);

  return { collapsedIds, expandNode, toggleCollapsed };
}

export function useExplorerSelection(
  nodes: ReadonlyArray<ContainerNode>,
  documentSummaries: ReadonlyArray<DocumentSummary>,
  options?: ExplorerDefaultSelectionPreference,
) {
  const preferredOrganizationId = options?.preferredOrganizationId ?? null;
  const preferredRootContainerId = options?.preferredRootContainerId ?? null;
  const { pendingSelectedDocument, selectDocument, selectedId, setSelectedId } =
    useExplorerSelectedId(
      nodes,
      documentSummaries,
      preferredRootContainerId,
      preferredOrganizationId,
    );
  const { collapsedIds, expandNode, toggleCollapsed } =
    useExplorerCollapsedIds(nodes);
  const selectedNode = useMemo(
    () =>
      selectedId !== null
        ? nodes.find((node) => node.id === selectedId)
        : getDefaultSelectedNode(nodes, {
            preferredOrganizationId,
            preferredRootContainerId,
          }),
    [nodes, preferredOrganizationId, preferredRootContainerId, selectedId],
  );
  const selectedDocument = useMemo(
    () =>
      selectedId !== null
        ? getDocumentByLocalId(documentSummaries, selectedId)
        : undefined,
    [documentSummaries, selectedId],
  );
  const selectedPendingDocument =
    pendingSelectedDocument?.id === selectedId ? pendingSelectedDocument : null;

  return {
    activeContainerId:
      selectedPendingDocument?.containerId ??
      (selectedDocument
        ? getSelectedDocumentActiveContainerId(selectedDocument, nodes)
        : undefined) ??
      selectedNode?.id ??
      null,
    collapsedIds,
    expandNode,
    selectedId,
    selectedNode,
    selectedDocument,
    selectDocument,
    setSelectedId,
    toggleCollapsed,
  };
}

export type ExplorerSelectionState = ReturnType<typeof useExplorerSelection>;
