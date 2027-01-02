import { afterEach, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import {
  flushIdentityLinkResolution,
  mockClipboardWrites,
} from "../../../../test/helpers/identity/identityLinkResolverTestKit";
import { COPY_IDENTITY_LINK_LABEL } from "../../../components/identity/CopyIdentityLinkMenuItem";
import { EXPLORER_LABELS } from "../labels";
import type { ExplorerContextMenuState } from "./ExplorerContextMenu";
import {
  ExplorerContextMenuLayerHarness,
  rootNode,
} from "./ExplorerContextMenuLayer.testUtils";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const documentContextMenu: ExplorerContextMenuState = {
  id: {
    kind: "document",
    containerId: rootNode.id,
    localId: "document-1",
  },
  position: { x: 12, y: 34 },
};

function buttonLabels(view: RenderResult): Array<string | null> {
  return view.getAllByRole("button").map((button) => button.textContent);
}

function expectHiddenButtons(
  view: RenderResult,
  labels: ReadonlyArray<string>,
) {
  for (const name of labels) {
    expect(view.queryByRole("button", { name })).toBeNull();
  }
}

function clickAndExpectClosed(view: RenderResult, name: string) {
  fireEvent.click(view.getByRole("button", { name }));
  expect(view.queryByRole("button", { name })).toBeNull();
}

function runContainerMenuClick(
  actionLabel: string,
  renderHarness: (record: (id: string) => void) => RenderResult,
): RenderResult {
  const containerIds: string[] = [];
  const view = renderHarness((containerId) => containerIds.push(containerId));
  clickAndExpectClosed(view, actionLabel);
  expect(containerIds).toEqual([rootNode.id]);
  return view;
}

async function runAsyncDocumentMutation(
  actionLabel: string,
  renderHarness: (
    record: (localId: string, containerId: string) => Promise<null>,
  ) => RenderResult,
  beforeClick?: (view: RenderResult) => void,
) {
  const calls: Array<{ containerId: string; localId: string }> = [];
  const view = renderHarness(async (localId, containerId) => {
    calls.push({ containerId, localId });
    return null;
  });
  beforeClick?.(view);
  fireEvent.click(view.getByRole("button", { name: actionLabel }));
  await waitFor(() => {
    expect(calls).toEqual([
      { containerId: rootNode.id, localId: "document-1" },
    ]);
  });
  expectHiddenButtons(view, [actionLabel]);
}

test("container upload delegates the target to the shared upload trigger", () => {
  const view = runContainerMenuClick("Upload", (record) =>
    render(<ExplorerContextMenuLayerHarness triggerUpload={record} />),
  );
  expect(view.container.querySelector('input[type="file"]')).toBeNull();
});

test("container upload is hidden for upload-protected containers", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness canUploadToContextMenuNode={false} />,
  );

  expectHiddenButtons(view, ["Upload"]);
});

test("container context menu opens a new structured document in the target", () => {
  runContainerMenuClick(EXPLORER_LABELS.newStructuredDocumentAction, (record) =>
    render(
      <ExplorerContextMenuLayerHarness
        openNewStructuredDocumentRoute={record}
      />,
    ),
  );
});

test("container context menu hides creation actions for protected containers", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness
      canCreateChildContextMenuNode={false}
      canCreateStructuredDocumentContextMenuNode={false}
    />,
  );

  expectHiddenButtons(view, [
    EXPLORER_LABELS.createChildFolderAction,
    EXPLORER_LABELS.newStructuredDocumentAction,
  ]);
});

test("container context menu hides Delete Forever for non-purgeable folders", () => {
  const view = render(<ExplorerContextMenuLayerHarness />);

  expectHiddenButtons(view, [EXPLORER_LABELS.documentPurgeAction]);
});

test("container context menu offers Empty Trash only where it is allowed", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness canMoveToTrashContextMenuNode />,
  );
  expectHiddenButtons(view, [EXPLORER_LABELS.containerEmptyTrashAction]);
  view.unmount();

  runContainerMenuClick(EXPLORER_LABELS.containerEmptyTrashAction, (record) =>
    render(
      <ExplorerContextMenuLayerHarness
        canEmptyTrashContextMenuNode
        openEmptyTrashModal={record}
      />,
    ),
  );
});

test("container context menu purges a folder under trash via Delete Forever", () => {
  runContainerMenuClick(EXPLORER_LABELS.documentPurgeAction, (record) =>
    render(
      <ExplorerContextMenuLayerHarness
        canPurgeContextMenuNode
        openPurgeModal={record}
      />,
    ),
  );
});

test("container context menu moves a folder to trash via Move to Trash", async () => {
  const trashedContainerIds: string[] = [];
  const view = render(
    <ExplorerContextMenuLayerHarness
      canMoveToTrashContextMenuNode
      moveContainerToTrash={async (containerId) => {
        trashedContainerIds.push(containerId);
        return null;
      }}
    />,
  );

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.containerMoveToTrashAction,
    }),
  );

  await waitFor(() => {
    expect(trashedContainerIds).toEqual([rootNode.id]);
  });
  expectHiddenButtons(view, [EXPLORER_LABELS.containerMoveToTrashAction]);
});

test("container context menu hides Move to Trash for non-trashable folders", () => {
  const view = render(<ExplorerContextMenuLayerHarness />);

  expectHiddenButtons(view, [EXPLORER_LABELS.containerMoveToTrashAction]);
});

test("container context menu opens Search scoped to the folder", () => {
  runContainerMenuClick(EXPLORER_LABELS.searchFolderAction, (record) =>
    render(<ExplorerContextMenuLayerHarness openSearchInContainer={record} />),
  );
});

const CONTACTS_BASE_BUTTONS = [
  EXPLORER_LABELS.searchFolderAction,
  EXPLORER_LABELS.documentInfoGetInfoAction,
  EXPLORER_LABELS.addToFavoritesAction,
] as const;

test("contacts container context menu only shows search, get info, favorite, and new contact", () => {
  runContainerMenuClick(EXPLORER_LABELS.newContactAction, (record) => {
    const view = render(
      <ExplorerContextMenuLayerHarness
        containerContextMenuVariant="contacts"
        openNewContactDocument={record}
      />,
    );
    expect(buttonLabels(view)).toEqual([
      ...CONTACTS_BASE_BUTTONS,
      EXPLORER_LABELS.newContactAction,
    ]);
    return view;
  });
});

test("contacts container context menu opens container info", () => {
  runContainerMenuClick(EXPLORER_LABELS.documentInfoGetInfoAction, (record) =>
    render(
      <ExplorerContextMenuLayerHarness
        containerContextMenuVariant="contacts"
        openContainerInfoRoute={record}
      />,
    ),
  );
});

// Like every other menu action, New Contact is left out, not greyed, when the
// folder forbids it; the Contacts toolbar does the same.
test("contacts container context menu leaves out a forbidden New Contact", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness
      canCreateContactContextMenuNode={false}
      containerContextMenuVariant="contacts"
    />,
  );

  expect(buttonLabels(view)).toEqual([...CONTACTS_BASE_BUTTONS]);
});

test("system container context menu hides unavailable actions", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness
      canCreateChildContextMenuNode={false}
      canCreateStructuredDocumentContextMenuNode={false}
      canUploadToContextMenuNode={false}
      containerContextMenuVariant="system"
    />,
  );

  expect(buttonLabels(view)).toEqual([...CONTACTS_BASE_BUTTONS]);
  expectHiddenButtons(view, [
    EXPLORER_LABELS.createChildFolderAction,
    EXPLORER_LABELS.newStructuredDocumentAction,
    "Upload",
    "Rename",
    "Move",
    EXPLORER_LABELS.containerMoveToTrashAction,
  ]);
});

test("document context menu deletes the selected document", async () => {
  await runAsyncDocumentMutation(EXPLORER_LABELS.documentDeleteAction, (fn) =>
    render(
      <ExplorerContextMenuLayerHarness
        canDeleteSelectedDocument
        contextMenu={documentContextMenu}
        deleteDocument={fn}
      />,
    ),
  );
});

test("Edit opens the targeted contact in its container and closes the menu", () => {
  const edits: string[][] = [];
  const view = render(
    <ExplorerContextMenuLayerHarness
      contextMenu={documentContextMenu}
      canEditContextMenuContact
      editContact={(id, containerId) => edits.push([id, containerId])}
    />,
  );
  clickAndExpectClosed(view, "Edit");
  expect(edits).toEqual([["document-1", rootNode.id]]);
});

test("document context menu hides unavailable actions", () => {
  const view = render(
    <ExplorerContextMenuLayerHarness contextMenu={documentContextMenu} />,
  );

  expect(buttonLabels(view)).toEqual([
    EXPLORER_LABELS.documentInfoGetInfoAction,
    EXPLORER_LABELS.addToFavoritesAction,
  ]);
  expectHiddenButtons(view, [
    "Edit",
    EXPLORER_LABELS.documentLinkAction,
    EXPLORER_LABELS.documentMoveAction,
    EXPLORER_LABELS.documentDeleteAction,
    EXPLORER_LABELS.documentPurgeAction,
  ]);
});

// Download's disabled/hidden case is covered by "hides unavailable actions".
test("document context menu downloads a file-backed document", () => {
  const downloads: string[] = [];
  const view = render(
    <ExplorerContextMenuLayerHarness
      canDownloadSelectedDocument
      contextMenu={documentContextMenu}
      downloadDocument={(localId) => downloads.push(localId)}
    />,
  );
  fireEvent.click(
    view.getByRole("button", { name: EXPLORER_LABELS.documentDownloadAction }),
  );
  expect(downloads).toEqual(["document-1"]);
});

test("document context menu purges the selected document forever", async () => {
  await runAsyncDocumentMutation(
    EXPLORER_LABELS.documentPurgeAction,
    (fn) =>
      render(
        <ExplorerContextMenuLayerHarness
          canPurgeSelectedDocument
          contextMenu={documentContextMenu}
          purgeDocument={fn}
        />,
      ),
    (view) => expectHiddenButtons(view, [EXPLORER_LABELS.documentDeleteAction]),
  );
});

const ADA_LINK = "https://app.example.test/app/contacts/import/ada";

test("contact document context menu copies a verified contact's identity link", async () => {
  const clipboard = mockClipboardWrites();
  try {
    const view = render(
      <ExplorerContextMenuLayerHarness
        contextMenu={documentContextMenu}
        contextMenuContactUserId="ada-user"
        identityLinks={{ "ada-user": ADA_LINK }}
      />,
    );

    fireEvent.click(
      await view.findByRole("button", { name: COPY_IDENTITY_LINK_LABEL }),
    );

    expect(clipboard.writes).toEqual([ADA_LINK]);
    expectHiddenButtons(view, [COPY_IDENTITY_LINK_LABEL]);
  } finally {
    clipboard.restore();
  }
});

for (const [name, userId] of [
  ["a document that is not a contact", null],
  ["a contact no link verified", "grace-user"],
] as const) {
  test(`document context menu omits the identity link for ${name}`, async () => {
    const clipboard = mockClipboardWrites();
    try {
      const view = render(
        <ExplorerContextMenuLayerHarness
          contextMenu={documentContextMenu}
          contextMenuContactUserId={userId}
          identityLinks={{ "ada-user": ADA_LINK }}
        />,
      );

      await flushIdentityLinkResolution();
      expect(buttonLabels(view)).toEqual([
        EXPLORER_LABELS.documentInfoGetInfoAction,
        EXPLORER_LABELS.addToFavoritesAction,
      ]);
    } finally {
      clipboard.restore();
    }
  });
}
