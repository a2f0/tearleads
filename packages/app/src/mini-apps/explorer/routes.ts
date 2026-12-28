import type { ContainerNode } from "@tearleads/client-sdk";
import { isExplorerOrphanedDocumentsId } from "../../stores/explorer/orphanedDocuments";
import {
  type ExplorerInfoPlace,
  FIRST_EXPLORER_INFO_PLACE,
  formatExplorerInfoPlace,
  parseExplorerInfoPlace,
} from "./model/explorerInfoPlace";

/** A page of tabs. Its place is left out where the page opens: its first tab. */
interface ExplorerInfoPage {
  place?: ExplorerInfoPlace | undefined;
}

/** What a folder that opens on its own document shows instead, if anything. */
export type ExplorerFolderPlace =
  | { view: "contents"; containerId: string }
  | { view: "row"; containerId: string; rowId: string };

export type ExplorerRoute =
  | { view: "selection"; folderPlace?: ExplorerFolderPlace | undefined }
  | { view: "blob-browser"; blobId: string | null; storageKey: string | null }
  | { view: "sync-lanes" }
  | ({ view: "sync-lane-detail"; laneKey: string } & ExplorerInfoPage)
  | { view: "outgoing" }
  | { view: "write-queue-entry"; entryKey: string }
  | { view: "incoming" }
  | { view: "new-structured-document"; containerId: string }
  | ({ view: "container-info"; containerId: string } & ExplorerInfoPage)
  | {
      view: "document-selection";
      containerId: string;
      localId: string;
      /** The row of the document whose detail stands in for it, if any. */
      rowId?: string | undefined;
    }
  | ({
      view: "document-info";
      containerId: string;
      localId: string;
    } & ExplorerInfoPage)
  | { view: "document-history"; containerId: string; localId: string };

export const DEFAULT_EXPLORER_ROUTE: ExplorerRoute = { view: "selection" };

export interface ExplorerRouteSnapshot {
  route: ExplorerRoute;
  selectedId?: string | null | undefined;
}

/**
 * Navigation options for the route actions a detail "Back" fallback uses. That
 * fallback only exists where the host has NO history entry to pop, so it must
 * replace the dead-end entry rather than push its parent on top: pushing would
 * create the single history entry that makes Back alternate between the two
 * routes forever (see chromeOwnsRouteBackedDetailBack).
 */
export interface ExplorerRouteNavigationOptions {
  replace?: boolean | undefined;
}

/** Opens the blob list, or in its place the blob an id or storage key names. */
export type OpenExplorerBlobRoute = (
  input?: {
    blobId?: string | null | undefined;
    storageKey?: string | null | undefined;
  },
  options?: ExplorerRouteNavigationOptions,
) => void;

export type ExplorerRouteSetter = (
  nextRoute: ExplorerRoute,
  selectedId?: string | null | undefined,
  options?: ExplorerRouteNavigationOptions,
) => void;

/** The folder whose contents are open in place of its own document, if any. */
export function readExplorerContentsFolderId(
  route: ExplorerRoute,
): string | null {
  return route.view === "selection" && route.folderPlace?.view === "contents"
    ? route.folderPlace.containerId
    : null;
}

/** Where a page of tabs is open; its first tab for any other route. */
export function readExplorerInfoPlace(route: ExplorerRoute): ExplorerInfoPlace {
  return ("place" in route && route.place) || FIRST_EXPLORER_INFO_PLACE;
}

/** The same page of tabs at another place. */
export function moveExplorerInfoRoute(
  route: ExplorerRoute,
  { rowKey, tab }: ExplorerInfoPlace,
): ExplorerRoute {
  switch (route.view) {
    case "container-info":
    case "document-info":
    case "sync-lane-detail":
      return {
        ...route,
        place: parseExplorerInfoPlace(route.view, tab, rowKey),
      };
    default:
      return route;
  }
}

function parseExplorerBlobRoute(
  pathSegments: ReadonlyArray<string>,
): ExplorerRouteSnapshot {
  const [, second, third, fourth, fifth] = pathSegments;
  if (second === "storage" && third) {
    return {
      route: {
        blobId: fourth === "blob" ? (fifth ?? null) : null,
        storageKey: third,
        view: "blob-browser",
      },
    };
  }

  if (second === "blob" && third) {
    return {
      route: { blobId: third, storageKey: null, view: "blob-browser" },
    };
  }

  return {
    route: { blobId: null, storageKey: null, view: "blob-browser" },
  };
}

function parseExplorerFolderPlace(
  containerId: string,
  name: string | undefined,
  rowId: string | undefined,
): ExplorerFolderPlace | undefined {
  if (name === "contents") return { containerId, view: "contents" };
  return name === "rows" && rowId
    ? { containerId, rowId, view: "row" }
    : undefined;
}

function formatExplorerFolderPlace(
  place: ExplorerFolderPlace,
): ReadonlyArray<string> {
  const folder = ["containers", place.containerId];
  return place.view === "contents"
    ? [...folder, "contents"]
    : [...folder, "rows", place.rowId];
}

function parseExplorerContainerRoute(
  pathSegments: ReadonlyArray<string>,
): ExplorerRouteSnapshot {
  const [, containerId, third, fourth, fifth, sixth, seventh] = pathSegments;
  if (!containerId) {
    return { route: DEFAULT_EXPLORER_ROUTE, selectedId: null };
  }

  if (third === "info") {
    return {
      route: {
        containerId,
        place: parseExplorerInfoPlace("container-info", fourth, fifth),
        view: "container-info",
      },
      selectedId: containerId,
    };
  }

  if (third === "new") {
    return {
      route: { containerId, view: "new-structured-document" },
      selectedId: containerId,
    };
  }

  if (third === "documents" && fourth) {
    if (fifth === "history") {
      return {
        route: { containerId, localId: fourth, view: "document-history" },
      };
    }

    return fifth === "info"
      ? {
          route: {
            containerId,
            localId: fourth,
            place: parseExplorerInfoPlace("document-info", sixth, seventh),
            view: "document-info",
          },
        }
      : {
          route: {
            containerId,
            localId: fourth,
            ...(fifth === "rows" && sixth ? { rowId: sixth } : {}),
            view: "document-selection",
          },
          selectedId: fourth,
        };
  }

  const folderPlace = parseExplorerFolderPlace(containerId, third, fourth);
  return {
    route: folderPlace
      ? { folderPlace, view: "selection" }
      : DEFAULT_EXPLORER_ROUTE,
    selectedId: containerId,
  };
}

function parseExplorerSyncRoute(
  pathSegments: ReadonlyArray<string>,
): ExplorerRouteSnapshot {
  const [, second, third, fourth] = pathSegments;
  if (second === "lanes" && third) {
    return {
      route: {
        laneKey: third,
        place: parseExplorerInfoPlace("sync-lane-detail", fourth, null),
        view: "sync-lane-detail",
      },
    };
  }

  return { route: { view: "sync-lanes" } };
}

function parseExplorerOutgoingRoute(
  pathSegments: ReadonlyArray<string>,
): ExplorerRouteSnapshot {
  const [, second, entryKey] = pathSegments;
  return second === "writes" && entryKey
    ? { route: { entryKey, view: "write-queue-entry" } }
    : { route: { view: "outgoing" } };
}

export function parseExplorerRouteSegments(
  pathSegments: ReadonlyArray<string>,
): ExplorerRouteSnapshot {
  const [first, second] = pathSegments;

  if (!first) {
    return { route: DEFAULT_EXPLORER_ROUTE, selectedId: null };
  }

  if (first === "items" && second) {
    return { route: DEFAULT_EXPLORER_ROUTE, selectedId: second };
  }

  if (first === "blobs") {
    return parseExplorerBlobRoute(pathSegments);
  }

  if (first === "sync") {
    return parseExplorerSyncRoute(pathSegments);
  }

  if (first === "outgoing") {
    return parseExplorerOutgoingRoute(pathSegments);
  }

  if (first === "incoming") return { route: { view: "incoming" } };

  if (first === "containers") {
    return parseExplorerContainerRoute(pathSegments);
  }

  return { route: DEFAULT_EXPLORER_ROUTE, selectedId: null };
}

export function formatExplorerRouteSegments(
  route: ExplorerRoute,
  selectedId?: string | null | undefined,
): ReadonlyArray<string> {
  switch (route.view) {
    case "selection":
      if (route.folderPlace) {
        return formatExplorerFolderPlace(route.folderPlace);
      }
      return selectedId ? ["items", selectedId] : [];
    case "blob-browser":
      return formatBlobBrowserSegments(route);
    case "sync-lanes":
      return ["sync"];
    case "sync-lane-detail":
      return [
        "sync",
        "lanes",
        route.laneKey,
        ...formatExplorerInfoPlace(route.place),
      ];
    case "outgoing":
      return ["outgoing"];
    case "write-queue-entry":
      return ["outgoing", "writes", route.entryKey];
    case "incoming":
      return ["incoming"];
    case "container-info":
      return [
        "containers",
        route.containerId,
        "info",
        ...formatExplorerInfoPlace(route.place),
      ];
    case "new-structured-document":
      return ["containers", route.containerId, "new"];
    case "document-selection":
      return [
        "containers",
        route.containerId,
        "documents",
        route.localId,
        ...(route.rowId ? ["rows", route.rowId] : []),
      ];
    case "document-history":
      return [
        "containers",
        route.containerId,
        "documents",
        route.localId,
        "history",
      ];
    default:
      return [
        "containers",
        route.containerId,
        "documents",
        route.localId,
        "info",
        ...formatExplorerInfoPlace(route.place),
      ];
  }
}

function formatBlobBrowserSegments(
  route: Extract<ExplorerRoute, { view: "blob-browser" }>,
): ReadonlyArray<string> {
  if (route.storageKey) {
    return route.blobId
      ? ["blobs", "storage", route.storageKey, "blob", route.blobId]
      : ["blobs", "storage", route.storageKey];
  }

  return route.blobId ? ["blobs", "blob", route.blobId] : ["blobs"];
}

export function isExplorerRouteAvailable(
  route: ExplorerRoute,
  nodes: ReadonlyArray<ContainerNode>,
): boolean {
  // Only container-backed routes can dangle; every other view is always
  // available.
  const target = route.view === "selection" ? route.folderPlace : route;
  if (!target || !("containerId" in target)) {
    return true;
  }

  const { containerId } = target;
  if (isExplorerOrphanedDocumentsId(containerId)) {
    return (
      route.view === "document-selection" ||
      route.view === "document-info" ||
      route.view === "document-history"
    );
  }

  return nodes.some((node) => node.id === containerId);
}
