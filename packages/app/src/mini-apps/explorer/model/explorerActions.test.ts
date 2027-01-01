import { expect, test } from "bun:test";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../labels";
import type { ExplorerActionSurface } from "./explorerActions";
import {
  EXPLORER_CONTAINER_ACTION_LAYOUTS,
  EXPLORER_CONTAINER_ACTIONS,
  getExplorerContainerActions,
} from "./explorerContainerActions";
import {
  EXPLORER_DOCUMENT_ACTION_LAYOUTS,
  EXPLORER_DOCUMENT_ACTIONS,
  type getExplorerDocumentActions,
  getExplorerDocumentKind,
} from "./explorerDocumentActions";

// Both targets' layouts, read through one loose shape.
const CATALOGS: ReadonlyArray<{
  readonly definitions: Readonly<Record<string, object>>;
  readonly layouts: Readonly<
    Record<
      string,
      ReadonlyArray<{ readonly action: string; readonly placement: string }>
    >
  >;
}> = [
  {
    definitions: EXPLORER_CONTAINER_ACTIONS,
    layouts: EXPLORER_CONTAINER_ACTION_LAYOUTS,
  },
  {
    definitions: EXPLORER_DOCUMENT_ACTIONS,
    layouts: EXPLORER_DOCUMENT_ACTION_LAYOUTS,
  },
];

/** What a surface must supply for the folder or document actions on it. */
type ContainerBindings<Surface extends ExplorerActionSurface> = Parameters<
  typeof getExplorerContainerActions<Surface>
>[2];
type DocumentBindings<Surface extends ExplorerActionSurface> = Parameters<
  typeof getExplorerDocumentActions<Surface>
>[2];

const noop = () => undefined;

function containerMenuBindings(
  capabilities: Partial<ContainerBindings<"menu">["capabilities"]>,
  ran: string[] = [],
): ContainerBindings<"menu"> {
  const record = (name: string) => (containerId: string) => {
    ran.push(`${name}:${containerId}`);
  };
  return {
    capabilities: {
      createChild: true,
      createContact: true,
      createDocument: true,
      emptyTrash: true,
      move: true,
      moveToTrash: true,
      purge: true,
      rename: true,
      upload: true,
      ...capabilities,
    },
    run: {
      createChild: record("createChild"),
      emptyTrash: record("emptyTrash"),
      getInfo: record("getInfo"),
      move: record("move"),
      moveToTrash: record("moveToTrash"),
      newContact: record("newContact"),
      newDocument: record("newDocument"),
      purge: record("purge"),
      rename: record("rename"),
      search: record("search"),
      upload: record("upload"),
    },
  };
}

test("Get Info is reached from menus only, for every kind of folder and document", () => {
  for (const { layouts } of CATALOGS) {
    for (const layout of Object.values(layouts)) {
      expect(layout.filter((entry) => entry.action === "getInfo")).toEqual([
        { action: "getInfo", placement: "menu" },
      ]);
    }
  }
});

test("every action a layout puts on the toolbar has a toolbar slot", () => {
  for (const { definitions, layouts } of CATALOGS) {
    for (const layout of Object.values(layouts)) {
      for (const entry of layout) {
        if (entry.placement === "menu") continue;
        expect(definitions[entry.action]).toHaveProperty("toolbar");
      }
    }
  }
});

test("a folder menu lists its kind's menu actions in layout order", () => {
  const ran: string[] = [];
  const actions = getExplorerContainerActions(
    "contacts",
    "menu",
    containerMenuBindings({ createContact: false }, ran),
  );

  expect(
    actions.map((action) =>
      action.kind === "command"
        ? [action.label, action.available]
        : [action.kind, true],
    ),
  ).toEqual([
    [EXPLORER_LABELS.searchFolderAction, true],
    [EXPLORER_LABELS.documentInfoGetInfoAction, true],
    ["favorite", true],
    [EXPLORER_LABELS.newContactAction, false],
  ]);

  const getInfo = actions[1];
  if (getInfo?.kind !== "command") throw new Error("Get Info is a command");
  getInfo.run("contacts-folder");
  expect(ran).toEqual(["getInfo:contacts-folder"]);
});

test("a folder toolbar keeps only toolbar actions, ordered by the layout", () => {
  const actions = getExplorerContainerActions("standard", "toolbar", {
    capabilities: {
      createChild: true,
      createContact: false,
      createDocument: false,
      upload: true,
    },
    run: {
      createChild: noop,
      newContact: noop,
      newDocument: noop,
      upload: noop,
    },
  });

  expect(
    actions.map((action) =>
      action.kind === "command"
        ? [action.label, action.available, action.toolbar?.priority]
        : null,
    ),
  ).toEqual([
    [EXPLORER_LABELS.newStructuredDocumentAction, false, 400],
    [EXPLORER_LABELS.createChildFolderAction, true, 200],
    [EXPLORER_LABELS.uploadAction, true, 300],
  ]);
});

test("a document reached through the Recovery collection is orphaned", () => {
  expect(getExplorerDocumentKind(null)).toBe("filed");
  expect(getExplorerDocumentKind("folder-1")).toBe("filed");
  expect(getExplorerDocumentKind(EXPLORER_ORPHANED_DOCUMENTS_ID)).toBe(
    "orphaned",
  );
});

// Compile-time checks: each surface's bindings are derived from the layouts,
// so a surface binds exactly the actions placed on it. Moving Get Info onto a
// toolbar would add it to these key sets and fail to compile until that
// toolbar binds it.
type SameKeys<Left, Right> = [Left] extends [Right]
  ? [Right] extends [Left]
    ? true
    : false
  : false;

const folderToolbarRunsExactly: SameKeys<
  keyof ContainerBindings<"toolbar">["run"],
  "createChild" | "newContact" | "newDocument" | "upload"
> = true;
const folderToolbarCapabilitiesExactly: SameKeys<
  keyof ContainerBindings<"toolbar">["capabilities"],
  "createChild" | "createContact" | "createDocument" | "upload"
> = true;
const documentToolbarRunsExactly: SameKeys<
  keyof DocumentBindings<"toolbar">["run"],
  "history" | "link" | "move"
> = true;

test("toolbar bindings cover exactly the toolbar's actions", () => {
  expect([
    folderToolbarRunsExactly,
    folderToolbarCapabilitiesExactly,
    documentToolbarRunsExactly,
  ]).toEqual([true, true, true]);
});
