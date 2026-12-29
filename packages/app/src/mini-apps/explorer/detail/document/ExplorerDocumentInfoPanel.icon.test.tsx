import { afterEach, expect, test } from "bun:test";
import type { BlobStore } from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createElement } from "react";
import {
  documentInfo,
  documentSummary,
  panelProps,
  renderDocumentInfoPanel,
} from "../../../../../test/helpers/explorer/documentInfoPanelFixtures";
import type { SetExplorerDocumentIconResult } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import {
  INITIAL_SAVED_ICON_OVERRIDE_STATE,
  transitionSavedIconOverride,
} from "../savedIconOverrideMachine";
import { ExplorerDocumentInfoPanel } from "./ExplorerDocumentInfoPanel";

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

// A blob store holding the avatar the document info names.
function avatarBlobStore(storageKey: string): BlobStore {
  return {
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
  for (const input of [
    {
      fallbackDocumentSummary: {
        ...documentSummary,
        effectiveAccessLevel: "read" as const,
        icon: "phosphor:star",
      },
    },
    {
      fallbackDocumentSummary: { ...documentSummary, icon: "phosphor:star" },
      isContainerReadOnly: () => true,
    },
  ]) {
    const view = renderDocumentInfoPanel({
      ...input,
      setDocumentIcon: async () => ({
        icon: null,
        saved: true,
        summary: documentSummary,
      }),
    });

    await view.findByText("General Details");
    openIconTab(view);
    expect(
      view.getByText("This document's icon cannot be changed."),
    ).toBeTruthy();
    expect(view.queryByRole("searchbox", { name: "Search icons" })).toBeNull();
    expect(view.queryByRole("button", { name: "Use Default" })).toBeNull();
    view.unmount();
  }
});

const AVATAR_NOTICE =
  "This document has an avatar photo, which takes precedence over its assigned icon.";

function renderVisualInfoPanel(options: {
  readonly documentKind: string;
  readonly fallbackAvatar?: {
    byteLength: number;
    mimeType: string;
    storageKey: string;
  };
  readonly icon: string | null;
  readonly loadedAvatar?: {
    byteLength: number;
    mimeType: string;
    storageKey: string;
  };
  readonly storageKey: string;
}) {
  const baseSummary = {
    ...documentSummary,
    documentKind: options.documentKind,
    icon: options.icon,
  };
  return renderDocumentInfoPanel({
    avatarBlobStore: avatarBlobStore(options.storageKey),
    fallbackDocumentSummary: options.fallbackAvatar
      ? { ...baseSummary, avatar: options.fallbackAvatar }
      : baseSummary,
    loadDocumentInfo: async () => ({
      ...documentInfo,
      local: {
        ...documentInfo.local,
        ...(options.loadedAvatar ? { avatar: options.loadedAvatar } : {}),
        documentKind: options.documentKind,
        icon: options.icon,
      },
    }),
    loadDocumentSummary: async () =>
      options.loadedAvatar
        ? { ...baseSummary, avatar: options.loadedAvatar }
        : baseSummary,
    setDocumentIcon: async (input) => ({
      icon: input.icon,
      saved: true,
      summary: {
        ...baseSummary,
        ...(options.loadedAvatar ? { avatar: options.loadedAvatar } : {}),
        icon: input.icon,
      },
    }),
  });
}

test("document avatar takes precedence over custom icon in info header and displays notice on icon tab", async () => {
  const avatar = {
    byteLength: 4,
    mimeType: "image/png",
    storageKey: "blob-avatar-1",
  };
  const view = renderVisualInfoPanel({
    documentKind: "tool",
    icon: "phosphor:star",
    loadedAvatar: avatar,
    storageKey: "blob-avatar-1",
  });

  await waitFor(() => {
    const img = view.container.querySelector(".mini-app-header img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toMatch(/^blob:/u);
  });
  expect(getHeaderIcon(view)).toBeUndefined();

  openIconTab(view);
  expect(view.getByText(AVATAR_NOTICE)).toBeTruthy();
  expect(getCurrentPickerIconName(view)).toBe("Star");
});

test("photo-capable document without an avatar renders its custom icon in the info header", async () => {
  // A list summary may still name a removed avatar; the loaded info decides.
  const view = renderVisualInfoPanel({
    documentKind: "tool",
    fallbackAvatar: {
      byteLength: 4,
      mimeType: "image/png",
      storageKey: "blob-stale",
    },
    icon: "phosphor:star",
    storageKey: "blob-stale",
  });

  await view.findByText("General Details");
  await waitFor(() => expect(getHeaderIcon(view)).toBe("phosphor:star"));
  expect(view.container.querySelector(".mini-app-header img")).toBeNull();

  openIconTab(view);
  expect(view.queryByText(AVATAR_NOTICE)).toBeNull();
});

test("image document shows its thumbnail in info header, lets a custom icon override it, and restores it on Use Default", async () => {
  const avatar = {
    byteLength: 4,
    mimeType: "image/png",
    storageKey: "blob-photo-1",
  };
  const view = renderVisualInfoPanel({
    documentKind: "image",
    fallbackAvatar: avatar,
    icon: null,
    loadedAvatar: avatar,
    storageKey: "blob-photo-1",
  });

  await waitFor(() => {
    const img = view.container.querySelector(
      ".mini-app-header img.mini-app-item-thumb-image",
    );
    expect(img?.getAttribute("src")).toMatch(/^blob:/u);
  });
  expect(getHeaderIcon(view)).toBeUndefined();

  openIconTab(view);
  expect(view.queryByText(AVATAR_NOTICE)).toBeNull();

  await pickBundledIcon(view, "rocket launch", "Rocket Launch");
  await waitFor(() =>
    expect(getHeaderIcon(view)).toBe("phosphor:rocket-launch"),
  );
  expect(view.container.querySelector(".mini-app-header img")).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Use Default" }));
  await waitFor(() => {
    const img = view.container.querySelector(
      ".mini-app-header img.mini-app-item-thumb-image",
    );
    expect(img?.getAttribute("src")).toMatch(/^blob:/u);
  });
  expect(getHeaderIcon(view)).toBeUndefined();

  // An undecodable small image falls back to the kind icon in the info header.
  const restoredImg = view.container.querySelector(
    ".mini-app-header img.mini-app-item-thumb-image",
  );
  if (restoredImg) fireEvent.error(restoredImg);
  expect(view.container.querySelector(".mini-app-header img")).toBeNull();
  expect(getHeaderIcon(view)).toBe("image");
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
