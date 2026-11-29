import { afterEach, expect, test } from "bun:test";
import type {
  BlobStore,
  DocumentAttachment,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { DocumentAvatarSource } from "../../../../document-types/shared/avatar/documentAvatarSource";
import type { SetExplorerDocumentIconResult } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import {
  INITIAL_SAVED_ICON_OVERRIDE_STATE,
  transitionSavedIconOverride,
} from "../savedIconOverrideMachine";
import { ExplorerDocumentInfoPanel } from "./ExplorerDocumentInfoPanel";
import {
  documentInfo,
  documentSummary,
  panelProps,
  renderDocumentInfoPanel,
} from "./ExplorerDocumentInfoPanel.testFixtures";

afterEach(() => cleanup());

function openIconTab(view: ReturnType<typeof renderDocumentInfoPanel>) {
  fireEvent.click(view.getByRole("tab", { name: "Icon" }));
}

function getHeaderIcon(view: ReturnType<typeof renderDocumentInfoPanel>) {
  return view.container
    .querySelector(".mini-app-header .explorer-detail-header-icon")
    ?.getAttribute("data-icon");
}

function getCurrentPickerIconName(
  view: ReturnType<typeof renderDocumentInfoPanel>,
) {
  return view.container.querySelector(".bundled-icon-picker-current-name")
    ?.textContent;
}

async function pickBundledIcon(
  view: ReturnType<typeof renderDocumentInfoPanel>,
  query: string,
  label: string,
) {
  const search = await view.findByRole("searchbox", { name: "Search icons" });
  fireEvent.change(search, { target: { value: query } });
  const tile = await view.findByRole("button", { name: label });
  fireEvent.click(tile);
}

function createLoadedAvatarSource(
  localId: string,
  storageKey: string,
): DocumentAvatarSource {
  const photo: DocumentAttachment = {
    byteLength: 4,
    contentSha256: "1".repeat(64),
    mimeType: "image/png",
    name: "drill.png",
    slotId: "equipment-photos:one",
  };
  const snapshot: DocumentSnapshot = {
    attachments: [photo],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: { [photo.slotId]: storageKey },
    canAttach: true,
    canWrite: true,
    currentAuthorId: "user-1",
    documentId: "document-1",
    documentKind: "tool",
    effectiveAccessLevel: "admin",
    fieldValidationIssues: [],
    icon: "phosphor:star",
    ready: true,
    rows: [],
    structuredFields: { avatarPhotoSlotId: photo.slotId },
    syncing: false,
    text: "",
    title: "Drill",
  };
  const store = {
    ensureInitialized: async () => true,
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
  const blobStore = {
    openByteSource: async (key: string) => {
      if (key !== storageKey) {
        return null;
      }
      const bytes = new Uint8Array([1, 2, 3, 4]);
      return {
        byteLength: bytes.byteLength,
        read: async () => bytes,
      };
    },
  } as unknown as BlobStore;
  return {
    blobStore,
    openDocument: async (doc) => (doc.localId === localId ? store : null),
    openedDocument: (id) => (id === localId ? store : null),
  };
}

test("document info icon tab updates custom icon and clears storage when reset to default", async () => {
  const calls: Array<{
    containerId: string | null;
    documentId: string | null;
    documentKind: string;
    icon: string | null;
    localId: string;
  }> = [];
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: { ...documentSummary, icon: null },
    setDocumentIcon: async (input) => {
      calls.push(input);
      return {
        icon: input.icon,
        saved: true,
        summary: { ...documentSummary, icon: input.icon },
      };
    },
  });

  await view.findByText("General Details");
  expect(getHeaderIcon(view)).toBe("note");

  openIconTab(view);
  expect(getCurrentPickerIconName(view)).toBe("Note");
  expect(
    (view.getByRole("button", { name: "Use Default" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  await pickBundledIcon(view, "rocket launch", "Rocket Launch");
  await waitFor(() => {
    expect(calls).toEqual([
      {
        containerId: "container-1",
        documentId: "document-1",
        documentKind: "note",
        icon: "phosphor:rocket-launch",
        localId: "local-document-1",
      },
    ]);
  });
  expect(getCurrentPickerIconName(view)).toBe("Rocket Launch");
  expect(getHeaderIcon(view)).toBe("phosphor:rocket-launch");

  // Resetting to the document kind's default icon stores null.
  fireEvent.click(view.getByRole("button", { name: "Use Default" }));
  await waitFor(() => {
    expect(calls).toHaveLength(2);
  });
  expect(calls[1]?.icon).toBeNull();
  expect(getCurrentPickerIconName(view)).toBe("Note");
  expect(getHeaderIcon(view)).toBe("note");
});

test("picking the catalog glyph a kind draws by default stores it as an explicit pick", async () => {
  const savedIcons: Array<string | null> = [];
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: {
      ...documentSummary,
      documentKind: "note",
      icon: "phosphor:star",
    },
    setDocumentIcon: async (input) => {
      savedIcons.push(input.icon);
      return {
        icon: input.icon,
        saved: true,
        summary: { ...documentSummary, documentKind: "note", icon: input.icon },
      };
    },
  });

  await view.findByText("General Details");
  expect(getHeaderIcon(view)).toBe("phosphor:star");

  openIconTab(view);
  // The pick names Phosphor's glyph, so it stays put under another icon
  // pack; only Use Default returns the document to its themed default.
  await pickBundledIcon(view, "note", "Note");
  await waitFor(() => {
    expect(savedIcons).toEqual(["phosphor:note"]);
  });
});

test("read-only and trashed documents show a read-only icon tab", async () => {
  const readOnlyView = renderDocumentInfoPanel({
    fallbackDocumentSummary: {
      ...documentSummary,
      effectiveAccessLevel: "read",
      icon: "phosphor:star",
    },
    setDocumentIcon: async () => ({
      icon: null,
      saved: true,
      summary: documentSummary,
    }),
  });

  await readOnlyView.findByText("General Details");
  openIconTab(readOnlyView);
  expect(
    readOnlyView.getByText("This document's icon cannot be changed."),
  ).toBeTruthy();
  expect(
    readOnlyView.queryByRole("searchbox", { name: "Search icons" }),
  ).toBeNull();
  expect(
    readOnlyView.queryByRole("button", { name: "Use Default" }),
  ).toBeNull();
  readOnlyView.unmount();

  const trashedView = renderDocumentInfoPanel({
    fallbackDocumentSummary: { ...documentSummary, icon: "phosphor:star" },
    isContainerReadOnly: () => true,
    setDocumentIcon: async () => ({
      icon: null,
      saved: true,
      summary: documentSummary,
    }),
  });

  await trashedView.findByText("General Details");
  openIconTab(trashedView);
  expect(
    trashedView.getByText("This document's icon cannot be changed."),
  ).toBeTruthy();
  expect(
    trashedView.queryByRole("searchbox", { name: "Search icons" }),
  ).toBeNull();
});

test("document avatar takes precedence over custom icon in info header and displays notice on icon tab", async () => {
  const avatarSource = createLoadedAvatarSource(
    "local-document-1",
    "blob-avatar-1",
  );
  const view = renderDocumentInfoPanel({
    documentAvatarSource: avatarSource,
    fallbackDocumentSummary: {
      ...documentSummary,
      documentKind: "tool",
      icon: "phosphor:star",
    },
    loadDocumentInfo: async () => ({
      ...documentInfo,
      local: {
        ...documentInfo.local,
        documentKind: "tool",
        icon: "phosphor:star",
      },
    }),
    loadDocumentSummary: async () => ({
      ...documentSummary,
      documentKind: "tool",
      icon: "phosphor:star",
    }),
    setDocumentIcon: async (input) => ({
      icon: input.icon,
      saved: true,
      summary: {
        ...documentSummary,
        documentKind: "tool",
        icon: input.icon,
      },
    }),
  });

  await waitFor(() => {
    const img = view.container.querySelector(".mini-app-header img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toMatch(/^blob:/u);
  });
  expect(getHeaderIcon(view)).toBeUndefined();

  openIconTab(view);
  expect(
    view.getByText(
      "This document has an avatar photo, which takes precedence over its assigned icon.",
    ),
  ).toBeTruthy();
  expect(getCurrentPickerIconName(view)).toBe("Star");
});

test("photo-capable document without an avatar renders its custom icon in the info header", async () => {
  const view = renderDocumentInfoPanel({
    documentAvatarSource: null,
    fallbackDocumentSummary: {
      ...documentSummary,
      documentKind: "tool",
      icon: "phosphor:star",
    },
    loadDocumentInfo: async () => ({
      ...documentInfo,
      local: {
        ...documentInfo.local,
        documentKind: "tool",
        icon: "phosphor:star",
      },
    }),
    loadDocumentSummary: async () => ({
      ...documentSummary,
      documentKind: "tool",
      icon: "phosphor:star",
    }),
    setDocumentIcon: async (input) => ({
      icon: input.icon,
      saved: true,
      summary: {
        ...documentSummary,
        documentKind: "tool",
        icon: input.icon,
      },
    }),
  });

  await view.findByText("General Details");
  expect(view.container.querySelector(".mini-app-header img")).toBeNull();
  expect(getHeaderIcon(view)).toBe("phosphor:star");

  openIconTab(view);
  expect(
    view.queryByText(
      "This document has an avatar photo, which takes precedence over its assigned icon.",
    ),
  ).toBeNull();
});

test("a stale icon save resolving after navigating A -> B -> A does not override A's icon", async () => {
  const pendingSave = Promise.withResolvers<SetExplorerDocumentIconResult>();
  const summaryA = { ...documentSummary, icon: null, id: "local-doc-a" };
  const summaryB = {
    ...documentSummary,
    icon: "phosphor:star",
    id: "local-doc-b",
  };
  const setDocumentIcon = () => pendingSave.promise;

  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: summaryA,
    loadDocumentSummary: async () => summaryA,
    localId: "local-doc-a",
    setDocumentIcon,
  });

  await view.findByText("General Details");
  openIconTab(view);
  await pickBundledIcon(view, "rocket launch", "Rocket Launch");

  // Navigate A -> B -> A while the first save is still in flight.
  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: summaryB,
        loadDocumentSummary: async () => summaryB,
        localId: "local-doc-b",
        setDocumentIcon,
      }),
    ),
  );
  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: summaryA,
        loadDocumentSummary: async () => summaryA,
        localId: "local-doc-a",
        setDocumentIcon,
      }),
    ),
  );

  // Resolve the stale save from the earlier A visit; A's header must stay at the kind's icon.
  await act(async () => {
    pendingSave.resolve({
      icon: "phosphor:rocket-launch",
      saved: true,
      summary: { ...summaryA, icon: "phosphor:rocket-launch" },
    });
  });

  expect(getHeaderIcon(view)).toBe("note");
});

test("savedIconOverrideMachine transitions through commit, stored catch-up, remote supersede, and reset", () => {
  const overridden = transitionSavedIconOverride(
    INITIAL_SAVED_ICON_OVERRIDE_STATE,
    {
      baseStoredIcon: null,
      currentStoredIcon: null,
      icon: "phosphor:star",
      type: "commit",
    },
  );
  expect(overridden).toEqual({
    baseStoredIcon: null,
    icon: "phosphor:star",
    status: "override",
  });
  expect(
    transitionSavedIconOverride(overridden, {
      storedIcon: null,
      type: "sync-stored",
    }),
  ).toBe(overridden);
  expect(
    transitionSavedIconOverride(overridden, {
      storedIcon: "phosphor:star",
      type: "sync-stored",
    }),
  ).toEqual(INITIAL_SAVED_ICON_OVERRIDE_STATE);
  expect(
    transitionSavedIconOverride(overridden, {
      storedIcon: "heart",
      type: "sync-stored",
    }),
  ).toEqual(INITIAL_SAVED_ICON_OVERRIDE_STATE);
  expect(transitionSavedIconOverride(overridden, { type: "reset" })).toEqual(
    INITIAL_SAVED_ICON_OVERRIDE_STATE,
  );
  // Already-updated stored prop clears immediately on commit.
  expect(
    transitionSavedIconOverride(INITIAL_SAVED_ICON_OVERRIDE_STATE, {
      baseStoredIcon: null,
      currentStoredIcon: "phosphor:star",
      icon: "phosphor:star",
      type: "commit",
    }),
  ).toEqual(INITIAL_SAVED_ICON_OVERRIDE_STATE);
});
