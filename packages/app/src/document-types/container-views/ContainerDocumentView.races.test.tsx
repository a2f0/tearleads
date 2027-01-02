import { expect, mock, spyOn, test } from "bun:test";
import type {
  ContainerDocumentQueries,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { act, render, waitFor } from "@testing-library/react";
import {
  listedDocument,
  personContact,
  personFolder,
  personFolderProps,
} from "../../../test/helpers/explorer/containerDocuments";
import {
  ContainerDocumentViewHost,
  replaceContactView,
} from "../../../test/helpers/explorer/containerDocumentViewHost";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import * as Contact from "../contact/ContactDocumentApp";
import * as Notes from "../note/NoteDocumentApp";

const restores = undoAfterEach();

function folderView(shown: ReturnType<typeof personFolderProps>) {
  return (
    <ContainerDocumentViewHost {...shown} onOpenDocument={() => {}}>
      <div>Normal listing</div>
    </ContainerDocumentViewHost>
  );
}

test("late notes and medications do not cross container or account boundaries", async () => {
  const noteRenderer = spyOn(Notes, "NoteDocumentApp").mockImplementation(
    (p) => <div>{p.localId}</div>,
  );
  restores.push(
    noteRenderer,
    spyOn(Contact, "ContactDocumentApp").mockImplementation(() => (
      <div>Contact</div>
    )),
  );
  const shown = personFolderProps();
  const pending =
    Promise.withResolvers<
      Awaited<
        ReturnType<
          ContainerDocumentQueries["listContainerDocumentSidebarWindow"]
        >
      >
    >();
  const loadNotes = mock(
    (_input: { documentKind?: string | undefined }) => pending.promise,
  );
  shown.documentQueries.listContainerDocumentSidebarWindow = loadNotes;
  const view = render(folderView(shown));
  // The contact view lists medications and notes; both answers arrive late.
  await waitFor(() =>
    expect(
      loadNotes.mock.calls.map(([input]) => input.documentKind).sort(),
    ).toEqual(["medication", "note"]),
  );
  view.rerender(
    folderView({
      ...personFolderProps(),
      node: { ...personFolder, id: "other" },
    }),
  );
  await waitFor(() =>
    expect(view.queryByText("No notes in this container.")).not.toBeNull(),
  );
  await act(async () => {
    pending.resolve({ rows: [listedDocument("note", 7)], totalCount: 1 });
  });
  expect(view.queryByText("note-7")).toBeNull();
  expect(view.queryByText("Note 7")).toBeNull();
  expect(noteRenderer).not.toHaveBeenCalled();
});

test.each(["no-primary", "unavailable", "failed"])(
  "%s primary keeps the listing without management controls",
  async (reason) => {
    const shown = personFolderProps();
    shown.documentQueries.loadContainerDocumentSummary = async () => {
      if (reason === "failed") throw new Error("Query failed");
      return null;
    };
    const node =
      reason === "no-primary"
        ? { ...personFolder, primaryDocumentId: null }
        : personFolder;
    const view = render(folderView({ ...shown, node }));
    await act(async () => {});
    expect(view.getByText("Normal listing")).toBeTruthy();
    expect(view.queryByText(/Primary document is unavailable/) !== null).toBe(
      reason === "unavailable",
    );
    expect(view.queryByRole("button", { name: "Contact view" })).toBeNull();
    expect(
      view.queryByRole("combobox", { name: "Primary document" }),
    ).toBeNull();
  },
);

test.each(["container", "account"])(
  "late lookups cannot display stale primary after %s navigation",
  async (reason) => {
    replaceContactView(restores, (p) => <div>{p.localId}</div>);
    const shown = personFolderProps();
    const old = Promise.withResolvers<DocumentSummary | null>();
    shown.documentQueries.loadContainerDocumentSummary = () => old.promise;
    const view = render(folderView(shown));
    const next = personFolderProps();
    if (reason === "container") next.node = { ...personFolder, id: "other" };
    next.documentQueries.loadContainerDocumentSummary = async () => ({
      ...personContact,
      id: "new-local",
    });
    view.rerender(folderView(next));
    await waitFor(() => expect(view.queryByText("new-local")).not.toBeNull());
    await act(async () => {
      old.resolve(personContact);
    });
    expect(view.queryByText("local-contact")).toBeNull();
    expect(view.getByText("new-local")).toBeTruthy();
  },
);
