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
import { StrictMode } from "react";
import { ExplorerRecoveryFolders } from "./ExplorerRecoveryFolders";

afterEach(cleanup);

const retained = {
  containerId: "retained",
  hasStructuralIntent: true,
  icon: null,
  name: "Queued rename",
  organizationId: "org",
  pendingUpdateCount: 1,
  revision: "revision-1",
};

const local: ContainerNode = {
  id: "local",
  kind: "container",
  metadataDocumentId: null,
  name: "Local child",
  organizationId: "org",
  parentId: "missing-parent",
  syncState: {
    category: null,
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 0,
    refusalCode: null,
    status: "local-only",
  },
};

test("synchronous double submit triggers discardRecoveryFolder only once", async () => {
  const deferred = Promise.withResolvers<boolean>();
  const discarded: Array<typeof retained> = [];
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[local]}
      currentOrganizationId="org"
      documentListRevision={0}
      documentQueries={
        {
          discardRecoveryFolder: async (input: typeof retained) => {
            discarded.push(input);
            return deferred.promise;
          },
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => [retained],
        } as unknown as ContainerDocumentQueries
      }
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {}}
      setSelectedId={() => {}}
    />,
  );

  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  const form = view.getByRole("dialog").querySelector("form");
  if (!form) throw new Error("Missing confirmation form");

  // Fire two submits synchronously in one act batch before React disables the button.
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  expect(discarded).toHaveLength(1);

  await act(async () => {
    deferred.resolve(true);
    await deferred.promise;
  });
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
});

test.each([
  { mode: "resolve-true" as const },
  { mode: "resolve-false" as const },
  { mode: "reject" as const },
])(
  "changing organization scope guards discard UI while keeping recovery notifications ($mode)",
  async ({ mode }) => {
    const deferred = Promise.withResolvers<boolean>();
    let changed = 0;
    const orgTwoFolder = {
      ...retained,
      name: "Org two folder",
      organizationId: "org-2",
    };
    const documentQueries = {
      discardRecoveryFolder: async () => deferred.promise,
      listRecoveryFolderMoveIds: async () => [],
      listRecoveryFolders: async (input: {
        currentOrganizationId: string | null;
      }) =>
        input.currentOrganizationId === "org-2" ? [orgTwoFolder] : [retained],
    } as unknown as ContainerDocumentQueries;
    const baseProps = {
      containerNodes: [],
      documentListRevision: 0,
      documentQueries,
      onContainerContextMenu: () => {},
      onRecoveryChanged: () => {
        changed += 1;
      },
      setSelectedId: () => {},
    };

    const view = render(
      <ExplorerRecoveryFolders {...baseProps} currentOrganizationId="org" />,
    );
    await view.findByText("Queued rename");
    fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
    const form = view.getByRole("dialog").querySelector("form");
    if (!form) throw new Error("Missing confirmation form");
    fireEvent.submit(form);

    // Switch organization while the old discard is still pending.
    view.rerender(
      <ExplorerRecoveryFolders {...baseProps} currentOrganizationId="org-2" />,
    );
    await view.findByText("Org two folder");
    expect(view.queryByRole("dialog")).toBeNull();

    // Late settlement from the previous org must not mutate org-2's list or error,
    // while a committed discard still notifies recovery summary listeners.
    await act(async () => {
      if (mode === "reject") {
        deferred.reject(new Error("Stale org-1 discard error"));
        await deferred.promise.catch(() => undefined);
      } else {
        deferred.resolve(mode === "resolve-true");
        await deferred.promise;
      }
    });
    expect(view.queryByText("Stale org-1 discard error")).toBeNull();
    expect(
      view.queryByText(
        "This folder changed. Review the updated copy before discarding it.",
      ),
    ).toBeNull();
    expect(changed).toBe(mode === "resolve-true" ? 1 : 0);
    expect(view.getByText("Org two folder")).toBeTruthy();
  },
);

test("unmounting while a discard is in flight still notifies on commit without state updates", async () => {
  const deferred = Promise.withResolvers<boolean>();
  let changed = 0;
  const view = render(
    <ExplorerRecoveryFolders
      containerNodes={[local]}
      currentOrganizationId="org"
      documentListRevision={0}
      documentQueries={
        {
          discardRecoveryFolder: async () => deferred.promise,
          listRecoveryFolderMoveIds: async () => [],
          listRecoveryFolders: async () => [retained],
        } as unknown as ContainerDocumentQueries
      }
      onContainerContextMenu={() => {}}
      onRecoveryChanged={() => {
        changed += 1;
      }}
      setSelectedId={() => {}}
    />,
  );

  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  const form = view.getByRole("dialog").querySelector("form");
  if (!form) throw new Error("Missing confirmation form");
  fireEvent.submit(form);

  view.unmount();
  await act(async () => {
    deferred.resolve(true);
    await deferred.promise;
  });
  expect(changed).toBe(1);
});

test("a failed discard preserves the confirmation dialog and recovers cleanly under StrictMode", async () => {
  let attempt = 0;
  const documentQueries = {
    discardRecoveryFolder: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Temporary disk busy");
      }
      return true;
    },
    listRecoveryFolderMoveIds: async () => [],
    listRecoveryFolders: async () => [retained],
  } as unknown as ContainerDocumentQueries;

  const view = render(
    <StrictMode>
      <ExplorerRecoveryFolders
        containerNodes={[local]}
        currentOrganizationId="org"
        documentListRevision={0}
        documentQueries={documentQueries}
        onContainerContextMenu={() => {}}
        onRecoveryChanged={() => {}}
        setSelectedId={() => {}}
      />
    </StrictMode>,
  );

  await view.findByText("Queued rename");
  fireEvent.click(view.getByRole("button", { name: "Discard local copy" }));
  const submit = () => {
    const form = view.getByRole("dialog").querySelector("form");
    if (!form) throw new Error("Missing confirmation form");
    fireEvent.submit(form);
  };
  submit();
  await view.findByText("Temporary disk busy");
  expect(view.getByRole("dialog")).toBeTruthy();

  submit();
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
  expect(view.queryByText("Temporary disk busy")).toBeNull();
});

test.each([{ mode: "resolve" as const }, { mode: "reject" as const }])(
  "changing organization scope guards notice dismissal UI while keeping recovery notifications ($mode)",
  async ({ mode }) => {
    const deferred = Promise.withResolvers<boolean>();
    let changed = 0;
    const sharedNotice = {
      createdAt: "2026-07-17T12:00:00.000Z",
      id: "notice-shared-id",
      kind: "container_move_reverted" as const,
      message: "",
      objectId: "folder-1",
      organizationId: "org",
      refusalCode: "destination_deleted" as const,
    };
    const orgTwoNotice = {
      ...sharedNotice,
      organizationId: "org-2",
    };
    const documentQueries = {
      dismissLocalSyncNotice: async () => deferred.promise,
      listLocalSyncNotices: async (input: {
        currentOrganizationId: string | null;
      }) =>
        input.currentOrganizationId === "org-2"
          ? [orgTwoNotice]
          : [sharedNotice],
      listRecoveryFolderMoveIds: async () => [],
      listRecoveryFolders: async () => [],
    } as unknown as ContainerDocumentQueries;
    const baseProps = {
      containerNodes: [],
      documentListRevision: 0,
      documentQueries,
      onContainerContextMenu: () => {},
      onRecoveryChanged: () => {
        changed += 1;
      },
      setSelectedId: () => {},
    };

    const view = render(
      <ExplorerRecoveryFolders {...baseProps} currentOrganizationId="org" />,
    );
    fireEvent.click(await view.findByRole("button", { name: "Dismiss" }));

    view.rerender(
      <ExplorerRecoveryFolders {...baseProps} currentOrganizationId="org-2" />,
    );
    await view.findByText("Folder move reverted");

    await act(async () => {
      if (mode === "reject") {
        deferred.reject(new Error("Stale org-1 notice error"));
        await deferred.promise.catch(() => undefined);
      } else {
        deferred.resolve(true);
        await deferred.promise;
      }
    });

    // Neither a stale error nor a stale removal may disturb org-2's notice,
    // while a committed dismissal still notifies recovery summary listeners.
    expect(view.queryByText("Stale org-1 notice error")).toBeNull();
    expect(view.getByText("Folder move reverted")).toBeTruthy();
    expect(changed).toBe(mode === "resolve" ? 1 : 0);
  },
);
