import { afterEach, expect, test } from "bun:test";
import type {
  ContainerDocumentQueries,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import {
  expectBusyFocusTrap,
  expectFocusWrapBoundaries,
} from "../../../../../test/helpers/modalFocusTrapTestUtils";
import { ExplorerRecoveryFolders } from "./ExplorerRecoveryFolders";

afterEach(cleanup);
const retained = {
  containerId: "retained",
  organizationId: "org",
  name: "Queued rename",
  icon: null,
  pendingUpdateCount: 1,
  hasStructuralIntent: true,
  revision: "revision-1",
};
const local: ContainerNode = {
  id: "local",
  organizationId: "org",
  name: "Local child",
  parentId: "missing-parent",
  metadataDocumentId: null,
  kind: "container",
  syncState: {
    category: null,
    pendingUpdateCount: 0,
    pendingAttachmentCount: 0,
    pendingAttachmentBytes: 0,
    lastError: null,
    refusalCode: null,
    status: "local-only" as const,
  },
};

const shared = {
  ...local,
  id: "shared",
  name: "Shared folder",
  metadataDocumentId: "metadata-shared",
  syncState: { ...local.syncState, status: "synced" as const },
};
const moving = { ...shared, id: "moving", name: "Queued move" };
const notices = [
  {
    createdAt: "2026-07-17T12:00:00.000Z",
    id: "notice-1",
    kind: "container_move_reverted" as const,
    message: "",
    objectId: "folder-1",
    organizationId: "org",
    refusalCode: "destination_deleted" as const,
  },
];

function fixture(
  discarded: Array<typeof retained>,
  result: boolean | (() => Promise<boolean>) = true,
) {
  const selected: Array<string | null> = [];
  const menus: string[] = [];
  const documentQueries = {
    listRecoveryFolderMoveIds: async () => [],
    listRecoveryFolders: async () => [retained],
    discardRecoveryFolder: async (input: typeof retained) => {
      discarded.push(input);
      return typeof result === "function" ? result() : result;
    },
  } as unknown as ContainerDocumentQueries;
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[local]}
      currentOrganizationId="org"
      documentQueries={documentQueries}
      onRecoveryChanged={() => {}}
      documentListRevision={0}
      setSelectedId={(id) => selected.push(id)}
      onContainerContextMenu={(_, id) => menus.push(id)}
    />,
  );
  return { ...view, selected, menus };
}

test("recovery exposes orphan local folders and requires confirmation before discarding retained edits", async () => {
  const discarded: Array<typeof retained> = [];
  const view = fixture(discarded);
  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Local child" }));
  expect(view.selected).toEqual(["local"]);
  fireEvent.click(
    view.getByRole("button", { name: "Actions for Local child" }),
  );
  expect(view.menus).toEqual(["local"]);
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  expect(discarded).toEqual([]);
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(discarded).toEqual([]);
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  const dialog = view.getByRole("dialog");
  const submit = dialog.querySelector('button[type="submit"]');
  if (!submit) throw new Error("Missing confirmation submit");
  fireEvent.click(submit);
  await waitFor(() => expect(discarded).toEqual([retained]));
  await waitFor(() => expect(view.queryByText("Queued rename")).toBeNull());
});

test("a stale confirmation keeps the retained folder visible", async () => {
  const discarded: Array<typeof retained> = [];
  const view = fixture(discarded, false);
  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  const submit = view
    .getByRole("dialog")
    .querySelector('button[type="submit"]');
  if (!submit) throw new Error("Missing confirmation submit");
  fireEvent.click(submit);
  await view.findByText(
    "This folder changed. Review the updated copy before discarding it.",
  );
  expect(view.getByText("Queued rename")).toBeTruthy();
});

test("sync snapshots keep the dialog open and a stale refusal reloads its revision", async () => {
  let calls = 0;
  let revision = "revision-1";
  const attempted: string[] = [];
  let changed = 0;
  const documentQueries = {
    listRecoveryFolderMoveIds: async () => [],
    listRecoveryFolders: async () => {
      calls += 1;
      return [{ ...retained, revision }];
    },
    discardRecoveryFolder: async (input: typeof retained) => {
      attempted.push(input.revision);
      revision = "revision-2";
      return input.revision === revision;
    },
  } as unknown as ContainerDocumentQueries;
  const props = {
    currentOrganizationId: "org",
    documentQueries,
    documentListRevision: 0,
    onRecoveryChanged: () => {
      changed += 1;
    },
    setSelectedId: () => {},
    onContainerContextMenu: () => {},
  };
  const view = render(
    <ExplorerRecoveryFolders {...props} containerNodes={[local]} />,
  );
  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  view.rerender(
    <ExplorerRecoveryFolders {...props} containerNodes={[{ ...local }]} />,
  );
  expect(view.getByRole("dialog")).toBeTruthy();
  expect(calls).toBe(1);
  const submit = () => {
    const button = view
      .getByRole("dialog")
      .querySelector('button[type="submit"]');
    if (!button) throw new Error("Missing confirmation submit");
    fireEvent.click(button);
  };
  submit();
  await waitFor(() => expect(calls).toBe(2));
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  submit();
  await waitFor(() => expect(changed).toBe(1));
  expect(attempted).toEqual(["revision-1", "revision-2"]);
});

test("recovery shows a queued move without listing an ordinary shared folder", async () => {
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[shared, moving]}
      currentOrganizationId="org"
      documentQueries={
        {
          listRecoveryFolders: async () => [],
          listRecoveryFolderMoveIds: async () => [moving.id],
        } as unknown as ContainerDocumentQueries
      }
      documentListRevision={0}
      onRecoveryChanged={() => {}}
      onContainerContextMenu={() => {}}
      setSelectedId={() => {}}
    />,
  );
  await view.findByText("Queued move");
  expect(view.queryByText("Shared folder")).toBeNull();
  expect(view.getByText("Pending folder move")).toBeTruthy();
});

test("recovery renders dismissible local sync notices and hides retained folders when empty", async () => {
  const dismissed: string[] = [];
  let changed = 0;
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[]}
      currentOrganizationId="org"
      documentQueries={
        {
          dismissLocalSyncNotice: async (noticeId: string) => {
            dismissed.push(noticeId);
            return true;
          },
          listLocalSyncNotices: async () => notices,
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => [],
        } as unknown as ContainerDocumentQueries
      }
      documentListRevision={0}
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {
        changed += 1;
      }}
      setSelectedId={() => {}}
    />,
  );

  await view.findByText("Folder move reverted");
  expect(view.queryByLabelText("Retained folders")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(dismissed).toEqual(["notice-1"]));
  await waitFor(() =>
    expect(view.queryByText("Folder move reverted")).toBeNull(),
  );
  expect(changed).toBe(1);
});

test.each([
  { failing: "listRecoveryFolders", hidden: "Queued rename" },
  { failing: "listRecoveryFolderMoveIds", hidden: "Queued move" },
  { failing: "listLocalSyncNotices", hidden: "Folder move reverted" },
])(
  "recovery shows the rest and an error while $failing fails",
  async ({ failing, hidden }) => {
    let refuses = true;
    const answer = (name: string, value: unknown) => async () => {
      if (refuses && name === failing) throw new Error("The engine refused.");
      return value;
    };
    const view = render(
      <ExplorerRecoveryFolders
        containerNodes={[moving]}
        currentOrganizationId="org"
        documentQueries={
          {
            listLocalSyncNotices: answer("listLocalSyncNotices", notices),
            listRecoveryFolderMoveIds: answer("listRecoveryFolderMoveIds", [
              moving.id,
            ]),
            listRecoveryFolders: answer("listRecoveryFolders", [retained]),
          } as unknown as ContainerDocumentQueries
        }
        documentListRevision={0}
        onContainerContextMenu={() => {}}
        onRecoveryChanged={() => {}}
        setSelectedId={() => {}}
      />,
    );
    const all = ["Queued rename", "Queued move", "Folder move reverted"];

    await view.findByText("The engine refused.");
    expect(all.filter((text) => !view.queryByText(text))).toEqual([hidden]);

    refuses = false;
    fireEvent.click(view.getByRole("button", { name: "Refresh list" }));
    await view.findByText(hidden);
    expect(all.filter((text) => !view.queryByText(text))).toEqual([]);
    expect(view.queryByText("The engine refused.")).toBeNull();

    // A later failure leaves the last answer in place.
    refuses = true;
    fireEvent.click(view.getByRole("button", { name: "Refresh list" }));
    await view.findByText("The engine refused.");
    expect(all.filter((text) => !view.queryByText(text))).toEqual([]);
  },
);

test("a refresh replaces the error of an earlier action", async () => {
  let refuses = false;
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[]}
      currentOrganizationId="org"
      documentQueries={
        {
          dismissLocalSyncNotice: async () => {
            throw new Error("The notice stayed.");
          },
          listLocalSyncNotices: async () => notices,
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => {
            if (refuses) throw new Error("The engine refused.");
            return [retained];
          },
        } as unknown as ContainerDocumentQueries
      }
      documentListRevision={0}
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {}}
      setSelectedId={() => {}}
    />,
  );
  await view.findByText("Queued rename");
  fireEvent.click(await view.findByRole("button", { name: "Dismiss" }));
  await view.findByText("The notice stayed.");

  refuses = true;
  fireEvent.click(view.getByRole("button", { name: "Refresh list" }));
  await view.findByText("The engine refused.");
  expect(view.queryByText("The notice stayed.")).toBeNull();
});

test("recovery groups detached organization folders and warns when detached documents exist", async () => {
  const detachedRetained = {
    ...retained,
    containerId: "detached-folder",
    name: "Former team notes",
    organizationId: "removed-org",
  };
  const view = render(
    <ExplorerRecoveryFolders
      accessibleOrganizationIds={["org"]}
      containerNodes={[]}
      currentOrganizationId="org"
      documentQueries={
        {
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => [detachedRetained],
        } as unknown as ContainerDocumentQueries
      }
      documentListRevision={0}
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {}}
      organizationNamesById={new Map([["removed-org", "Former Org"]])}
      setSelectedId={() => {}}
    />,
  );

  await view.findByText("Former team notes");
  expect(view.getByText("Detached organizations")).toBeTruthy();
  expect(view.getByText(/Former Org/)).toBeTruthy();

  cleanup();
  const docOnly = render(
    <ExplorerRecoveryFolders
      accessibleOrganizationIds={["org"]}
      containerNodes={[]}
      currentOrganizationId="org"
      documentQueries={
        {
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => [],
        } as unknown as ContainerDocumentQueries
      }
      documentListRevision={0}
      hasDetachedRecoveryItems
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {}}
      setSelectedId={() => {}}
    />,
  );

  await docOnly.findByText("Detached organizations");
  expect(docOnly.queryByLabelText("Retained folders")).toBeNull();
});

test("recovery discard dialog focuses Cancel, traps Tab, guards Escape while discarding, and restores focus", async () => {
  const deferred = Promise.withResolvers<boolean>();
  const view = fixture([], () => deferred.promise);

  await view.findByText("Queued rename");
  const trigger = view.getByRole("button", { name: "Discard local copy" });
  const refreshButton = view.getByRole("button", { name: "Refresh list" });
  act(() => {
    trigger.focus();
  });
  fireEvent.click(trigger);

  const dialog = view.getByRole("dialog", {
    name: "Discard local folder copy?",
  });
  const cancelButton = view.getByRole("button", { name: "Cancel" });
  const submitButton = dialog.querySelector('button[type="submit"]');
  if (!(submitButton instanceof HTMLElement)) {
    throw new Error("Missing confirmation submit");
  }

  expect(document.activeElement).toBe(cancelButton);
  expectFocusWrapBoundaries(cancelButton, submitButton);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Reopen and submit: Escape must not dismiss while discarding and Tab stays trapped.
  fireEvent.click(trigger);
  const busyDialog = view.getByRole("dialog", {
    name: "Discard local folder copy?",
  });
  const form = busyDialog.querySelector("form");
  if (!form) throw new Error("Missing confirmation form");
  fireEvent.submit(form);

  fireEvent.keyDown(document, { key: "Escape" });
  expect(
    view.getByRole("dialog", { name: "Discard local folder copy?" }),
  ).toBeTruthy();
  expectBusyFocusTrap(busyDialog, refreshButton);

  await act(async () => {
    deferred.resolve(true);
    await deferred.promise;
  });
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
});
