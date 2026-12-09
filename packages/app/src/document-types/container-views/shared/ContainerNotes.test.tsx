import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import * as Notes from "../../note/NoteDocumentApp";
import { ContainerNotes } from "./ContainerNotes";

afterEach(cleanup);

test("sync revision refresh keeps embedded notes mounted without flashing loading", async () => {
  let mountCount = 0;
  let unmountCount = 0;
  const noteSpy = spyOn(Notes, "NoteDocumentApp").mockImplementation(
    function StubNoteDocumentApp(props) {
      useEffect(() => {
        mountCount += 1;
        return () => {
          unmountCount += 1;
        };
      }, []);
      return <div data-testid={`note-${props.localId}`}>{props.localId}</div>;
    },
  );

  try {
    const pending = Promise.withResolvers<{
      rows: Array<{
        containerId: string;
        documentId: string;
        documentKind: string;
        localId: string;
        syncState: typeof syncedContainerDocumentObjectSyncState;
        title: string;
        updatedAt: null;
      }>;
      totalCount: number;
    }>();
    let calls = 0;
    const queries = {
      listContainerDocumentSidebarWindow: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve({
            rows: [
              {
                containerId: "folder-1",
                documentId: "remote-note-1",
                documentKind: "note",
                localId: "note-1",
                syncState: syncedContainerDocumentObjectSyncState,
                title: "First Note",
                updatedAt: null,
              },
            ],
            totalCount: 1,
          });
        }
        return pending.promise;
      },
    } as unknown as ContainerDocumentQueries;

    const view = render(
      <ContainerNotes
        containerId="folder-1"
        documentQueries={queries}
        onOpenDocument={() => undefined}
        revision={0}
      />,
    );
    const noteNode = await view.findByTestId("note-note-1");
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    view.rerender(
      <ContainerNotes
        containerId="folder-1"
        documentQueries={queries}
        onOpenDocument={() => undefined}
        revision={1}
      />,
    );
    await waitFor(() => expect(calls).toBe(2));

    expect(view.queryByText("Loading notes…")).toBeNull();
    expect(view.getByTestId("note-note-1")).toBe(noteNode);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);

    await act(async () =>
      pending.resolve({
        rows: [
          {
            containerId: "folder-1",
            documentId: "remote-note-1",
            documentKind: "note",
            localId: "note-1",
            syncState: syncedContainerDocumentObjectSyncState,
            title: "Updated Note",
            updatedAt: null,
          },
        ],
        totalCount: 1,
      }),
    );

    expect(
      await view.findByRole("button", { name: "Open Updated Note" }),
    ).toBeTruthy();
    expect(view.getByTestId("note-note-1")).toBe(noteNode);
    expect(mountCount).toBe(1);
    expect(unmountCount).toBe(0);
  } finally {
    noteSpy.mockRestore();
  }
});
