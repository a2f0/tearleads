import { expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import {
  createExplorerOrphanedDocumentsNode,
  EXPLORER_ORPHANED_DOCUMENTS_ID,
} from "../../stores/explorer/orphanedDocuments";
import {
  type ExplorerRoute,
  formatExplorerRouteSegments,
  isExplorerRouteAvailable,
  parseExplorerRouteSegments,
} from "./routes";

const nodes = [
  {
    id: "container-1",
    kind: "container",
    name: "Container",
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
  },
] satisfies ReadonlyArray<ContainerNode>;

test("explorer document-info route is available when its container exists", () => {
  expect(
    isExplorerRouteAvailable(
      {
        containerId: "container-1",
        localId: "local-document-1",
        view: "document-info",
      },
      nodes,
    ),
  ).toBe(true);
});

test("explorer document-info route is unavailable when its container is gone", () => {
  expect(
    isExplorerRouteAvailable(
      {
        containerId: "missing-container",
        localId: "local-document-1",
        view: "document-info",
      },
      nodes,
    ),
  ).toBe(false);
});

test("explorer document-history route follows its container like document-info", () => {
  const route = {
    localId: "local-document-1",
    view: "document-history",
  } as const;

  expect(
    isExplorerRouteAvailable({ ...route, containerId: "container-1" }, nodes),
  ).toBe(true);
  expect(
    isExplorerRouteAvailable(
      { ...route, containerId: "missing-container" },
      nodes,
    ),
  ).toBe(false);
});

test("explorer document-history route round-trips through its path", () => {
  const segments = [
    "containers",
    "container-1",
    "documents",
    "document-1",
    "history",
  ];
  const parsed = parseExplorerRouteSegments(segments);

  // Like document-info, it names the document without selecting it.
  expect(parsed).toEqual({
    route: {
      containerId: "container-1",
      localId: "document-1",
      view: "document-history",
    },
  });
  expect(formatExplorerRouteSegments(parsed.route)).toEqual(segments);
});

test("recovery document route remains available while its virtual node loads", () => {
  expect(
    isExplorerRouteAvailable(
      {
        containerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
        localId: "local-document-1",
        view: "document-selection",
      },
      [],
    ),
  ).toBe(true);
});

test("recovery collection never exposes container-info", () => {
  expect(
    isExplorerRouteAvailable(
      {
        containerId: EXPLORER_ORPHANED_DOCUMENTS_ID,
        view: "container-info",
      },
      [createExplorerOrphanedDocumentsNode("org-1", "Orphaned Documents")],
    ),
  ).toBe(false);
});

test("explorer blob-browser route does not require a selected container", () => {
  expect(
    isExplorerRouteAvailable(
      {
        blobId: "blob-1",
        storageKey: null,
        view: "blob-browser",
      },
      [],
    ),
  ).toBe(true);
});

test("explorer sync-lanes route does not require a selected container", () => {
  expect(
    isExplorerRouteAvailable(
      {
        view: "sync-lanes",
      },
      [],
    ),
  ).toBe(true);
});

test("explorer sync-lane detail route does not require a selected container", () => {
  expect(
    isExplorerRouteAvailable(
      {
        laneKey: "documents:local-1",
        view: "sync-lane-detail",
      },
      [],
    ),
  ).toBe(true);
});

test("explorer direction routes do not require a selected container", () => {
  expect(isExplorerRouteAvailable({ view: "outgoing" }, [])).toBe(true);
  expect(isExplorerRouteAvailable({ view: "incoming" }, [])).toBe(true);
  expect(
    isExplorerRouteAvailable(
      { entryKey: "document::document-1", view: "write-queue-entry" },
      [],
    ),
  ).toBe(true);
});

test("explorer write-queue entry route round-trips its entry key", () => {
  expect(
    parseExplorerRouteSegments(["outgoing", "writes", "document::document-1"]),
  ).toEqual({
    route: { entryKey: "document::document-1", view: "write-queue-entry" },
  });
  expect(
    formatExplorerRouteSegments({
      entryKey: "document::document-1",
      view: "write-queue-entry",
    }),
  ).toEqual(["outgoing", "writes", "document::document-1"]);
});

test("explorer Outgoing route round-trips, and any other path under it opens the table", () => {
  expect(parseExplorerRouteSegments(["outgoing"])).toEqual({
    route: { view: "outgoing" },
  });
  expect(formatExplorerRouteSegments({ view: "outgoing" })).toEqual([
    "outgoing",
  ]);
  // The table has no sections, so the old section paths open it too.
  for (const second of ["uploads", "writes", "elsewhere"]) {
    expect(parseExplorerRouteSegments(["outgoing", second])).toEqual({
      route: { view: "outgoing" },
    });
  }
});

test("explorer Incoming route round-trips", () => {
  expect(parseExplorerRouteSegments(["incoming"])).toEqual({
    route: { view: "incoming" },
  });
  expect(formatExplorerRouteSegments({ view: "incoming" })).toEqual([
    "incoming",
  ]);
});

test("the replaced per-panel paths no longer open a hub tab", () => {
  for (const first of ["writes", "uploads", "downloads"]) {
    expect(parseExplorerRouteSegments([first])).toEqual({
      route: { view: "selection" },
      selectedId: null,
    });
  }
});

test("explorer route segments cover selection and detail routes", () => {
  expect(parseExplorerRouteSegments(["items", "container-1"])).toEqual({
    route: { view: "selection" },
    selectedId: "container-1",
  });
  expect(
    parseExplorerRouteSegments([
      "containers",
      "container-1",
      "documents",
      "document-1",
    ]),
  ).toEqual({
    route: {
      containerId: "container-1",
      localId: "document-1",
      view: "document-selection",
    },
    selectedId: "document-1",
  });
  expect(
    parseExplorerRouteSegments([
      "containers",
      "container-1",
      "documents",
      "document-1",
      "info",
    ]),
  ).toEqual({
    route: {
      containerId: "container-1",
      localId: "document-1",
      view: "document-info",
    },
  });
  expect(
    parseExplorerRouteSegments(["blobs", "storage", "store-1", "blob", "b1"]),
  ).toEqual({
    route: {
      blobId: "b1",
      storageKey: "store-1",
      view: "blob-browser",
    },
  });
  expect(parseExplorerRouteSegments(["sync"])).toEqual({
    route: {
      view: "sync-lanes",
    },
  });
  expect(
    parseExplorerRouteSegments(["sync", "lanes", "documents:local-1"]),
  ).toEqual({
    route: {
      laneKey: "documents:local-1",
      view: "sync-lane-detail",
    },
  });

  expect(
    formatExplorerRouteSegments({
      containerId: "container-1",
      view: "container-info",
    }),
  ).toEqual(["containers", "container-1", "info"]);
  expect(
    formatExplorerRouteSegments({
      containerId: "container-1",
      localId: "document-1",
      view: "document-selection",
    }),
  ).toEqual(["containers", "container-1", "documents", "document-1"]);
  expect(
    formatExplorerRouteSegments({ view: "selection" }, "document-1"),
  ).toEqual(["items", "document-1"]);
  expect(formatExplorerRouteSegments({ view: "sync-lanes" })).toEqual(["sync"]);
  expect(
    formatExplorerRouteSegments({
      laneKey: "documents:local-1",
      view: "sync-lane-detail",
    }),
  ).toEqual(["sync", "lanes", "documents:local-1"]);
});

test.each<[ReadonlyArray<string>, ExplorerRoute]>([
  [
    ["containers", "container-1", "info", "sharing"],
    {
      containerId: "container-1",
      place: { rowKey: null, tab: "sharing" },
      view: "container-info",
    },
  ],
  [
    ["containers", "container-1", "info", "security", "container-0"],
    {
      containerId: "container-1",
      place: { rowKey: "container-0", tab: "security" },
      view: "container-info",
    },
  ],
  [
    [
      "containers",
      "container-1",
      "documents",
      "document-1",
      "info",
      "blobs",
      "slot-1:storage-1",
    ],
    {
      containerId: "container-1",
      localId: "document-1",
      place: { rowKey: "slot-1:storage-1", tab: "blobs" },
      view: "document-info",
    },
  ],
  [
    ["sync", "lanes", "documents:local-1", "timing"],
    {
      laneKey: "documents:local-1",
      place: { rowKey: null, tab: "timing" },
      view: "sync-lane-detail",
    },
  ],
])("the path %p names a tab, or a row of its table", (path, route) => {
  expect(parseExplorerRouteSegments(path).route).toEqual(route);
  expect(formatExplorerRouteSegments(route)).toEqual(path);
});

test("a page of tabs leaves out its first tab, and what it does not have", () => {
  const info = ["containers", "container-1", "info"];
  for (const rest of [
    ["general"],
    ["general", "row"],
    ["links"],
    ["", "row"],
  ]) {
    const { route } = parseExplorerRouteSegments([...info, ...rest]);
    expect(formatExplorerRouteSegments(route)).toEqual(info);
  }
  // A tab without a table has no row to open.
  const { route } = parseExplorerRouteSegments([...info, "sharing", "row"]);
  expect(formatExplorerRouteSegments(route)).toEqual([...info, "sharing"]);
});

test("a document's open row is part of its route", () => {
  const document = ["containers", "container-1", "documents", "document-1"];
  const route = {
    containerId: "container-1",
    localId: "document-1",
    rowId: "row-1",
    view: "document-selection",
  } as const;
  expect(formatExplorerRouteSegments(route)).toEqual([
    ...document,
    "rows",
    "row-1",
  ]);
  expect(parseExplorerRouteSegments([...document, "rows", "row-1"])).toEqual({
    route,
    selectedId: "document-1",
  });
  // A path that names no row is the document's own.
  expect(parseExplorerRouteSegments([...document, "rows"])).toEqual(
    parseExplorerRouteSegments(document),
  );
});

test.each([
  {
    folderPlace: { containerId: "container-1", view: "contents" },
    path: ["contents"],
  },
  {
    folderPlace: { containerId: "container-1", rowId: "row-1", view: "row" },
    path: ["rows", "row-1"],
  },
] as const)(
  "a folder's place $path is on the folder's path",
  ({ folderPlace, path }) => {
    const route: ExplorerRoute = { folderPlace, view: "selection" };
    const segments = ["containers", "container-1", ...path];
    expect(formatExplorerRouteSegments(route, "container-1")).toEqual(segments);
    expect(parseExplorerRouteSegments(segments)).toEqual({
      route,
      selectedId: "container-1",
    });
    expect(isExplorerRouteAvailable(route, nodes)).toBe(true);
    expect(isExplorerRouteAvailable(route, [])).toBe(false);
  },
);

test("a folder's path without a known place is the folder", () => {
  for (const path of [["rows"], ["elsewhere"]]) {
    expect(
      parseExplorerRouteSegments(["containers", "container-1", ...path]),
    ).toEqual({ route: { view: "selection" }, selectedId: "container-1" });
  }
});
