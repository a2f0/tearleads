import { expect, spyOn, test } from "bun:test";
import type { ContainerDocumentQueries } from "@tearleads/client-sdk";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { HostBack } from "../../../test/helpers/documentRowHost";
import {
  listedDocument,
  personContact,
  personFolderProps,
} from "../../../test/helpers/explorer/containerDocuments";
import {
  ContainerDocumentViewHost,
  replaceContactView,
} from "../../../test/helpers/explorer/containerDocumentViewHost";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import * as Contact from "../contact/ContactDocumentApp";
import * as Notes from "../note/NoteDocumentApp";
import { DocumentRowDetail } from "../shared/DocumentRowDetail";
import { useDocumentRowPlace } from "../shared/DocumentRowPlace";

const restores = undoAfterEach();

function folderView(queries: Partial<ContainerDocumentQueries> = {}) {
  const shown = personFolderProps();
  return (
    <ContainerDocumentViewHost
      {...shown}
      documentQueries={Object.assign(shown.documentQueries, queries)}
      onOpenDocument={() => {}}
    >
      <div>Normal listing</div>
    </ContainerDocumentViewHost>
  );
}

test("missing primary falls back to contents without management controls", async () => {
  const view = render(
    folderView({ loadContainerDocumentSummary: async () => null }),
  );
  await waitFor(() =>
    expect(
      view.queryByText(
        "Primary document is unavailable on this device. Showing contents.",
      ) !== null,
    ).toBe(true),
  );
  expect(view.queryByText("Normal listing") !== null).toBe(true);
  expect(view.queryByRole("combobox", { name: "Primary document" })).toBeNull();
  expect(view.queryByRole("button", { name: /primary document/i })).toBeNull();
});

test("contact view shows scoped read-only notes below it in bounded pages", async () => {
  restores.push(
    spyOn(Contact, "ContactDocumentApp").mockImplementation(() => (
      <div>Contact panel</div>
    )),
    spyOn(Notes, "NoteDocumentApp").mockImplementation((p) => (
      <div>
        {p.localId}:{p.containerId}:{String(p.readOnly)}
      </div>
    )),
  );
  const requests: unknown[] = [];
  const view = render(
    folderView({
      listContainerDocumentSidebarWindow: async (input) => {
        // The contact view also lists medications; this test follows the notes.
        if (input.documentKind !== "note") return { rows: [], totalCount: 0 };
        requests.push(input);
        return {
          rows: Array.from(
            { length: Math.min(input.limit, 6 - input.offset) },
            (_, index) => listedDocument("note", input.offset + index),
          ),
          totalCount: 6,
        };
      },
    }),
  );
  await waitFor(() =>
    expect(view.queryByText("note-0:folder:true") !== null).toBe(true),
  );
  expect(view.container.textContent?.indexOf("Contact panel")).toBeLessThan(
    view.container.textContent?.indexOf("note-0") ?? 0,
  );
  expect(view.queryByText("note-5:folder:true")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Next notes" }));
  await waitFor(() =>
    expect(view.queryByText("note-5:folder:true") !== null).toBe(true),
  );
  expect(view.queryByText("note-0:folder:true")).toBeNull();
  expect(requests).toEqual([
    { containerId: "folder", documentKind: "note", offset: 0, limit: 5 },
    { containerId: "folder", documentKind: "note", offset: 5, limit: 5 },
  ]);
});

test("registered primary renders with its exact identity and can return to Contents", async () => {
  replaceContactView(restores, (p) => (
    <div>
      Contact {p.localId} in {p.containerId}
    </div>
  ));
  const view = render(folderView());
  await waitFor(() =>
    expect(view.queryByText("Contact local-contact in folder") !== null).toBe(
      true,
    ),
  );
  expect(view.queryByText("Normal listing")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Contents" }));
  expect(view.queryByText("Normal listing") !== null).toBe(true);
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Contact view" }));
  });
  expect(view.queryByText("Contact local-contact in folder") !== null).toBe(
    true,
  );
});

test("a row opened in a folder's view stands in for the view, under its title", async () => {
  function RowOpener() {
    const { openRow, openRowId } = useDocumentRowPlace();
    return (
      <>
        <button onClick={() => openRow("row", null)} type="button">
          Open row
        </button>
        {openRowId ? (
          <DocumentRowDetail
            createdAt=""
            createdBy={{ status: "unknown" }}
            currentAuthorId={null}
            fields={[]}
            title="Home"
            updatedAt=""
            updatedBy={{ status: "unknown" }}
          />
        ) : null}
      </>
    );
  }
  replaceContactView(restores, RowOpener);
  const view = render(
    <WithWindowToolbar>
      <HostBack />
      {folderView()}
    </WithWindowToolbar>,
  );
  const opener = await view.findByRole("button", { name: "Open row" });
  fireEvent.click(opener);
  const place = view.getByRole("region", { name: "Home" }).parentElement
    ?.parentElement;
  expect(place?.contains(opener)).toBe(true);
  expect(place?.contains(view.getByText("Ada"))).toBe(false);
  fireEvent.click(view.getByRole("button", { name: "Back to Document" }));
  expect(view.queryByRole("region", { name: "Home" })).toBeNull();
});

test.each(["note", "future-kind"])(
  "%s primary without a specialized view shows the default notes view",
  async (documentKind) => {
    restores.push(
      spyOn(Notes, "NoteDocumentApp").mockImplementation((p) => (
        <div>preview {p.localId}</div>
      )),
    );
    const view = render(
      folderView({
        listContainerDocumentSidebarWindow: async () => ({
          rows: [listedDocument("note", 0)],
          totalCount: 1,
        }),
        loadContainerDocumentSummary: async () => ({
          ...personContact,
          documentKind,
          title: "Follow-up",
        }),
      }),
    );
    await waitFor(() =>
      expect(view.queryByText("preview note-0")).not.toBeNull(),
    );
    expect(view.getByRole("heading", { name: "Follow-up" })).toBeTruthy();
    expect(view.queryByText("Normal listing")).toBeNull();
    expect(view.queryByRole("button", { name: "Contact view" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Contents" }));
    expect(view.queryByText("Normal listing")).not.toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Notes view" }));
    await waitFor(() =>
      expect(view.queryByText("preview note-0")).not.toBeNull(),
    );
  },
);
