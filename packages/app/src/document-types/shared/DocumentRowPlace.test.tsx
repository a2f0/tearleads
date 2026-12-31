import { afterEach, expect, test } from "bun:test";
import { useWindowBackActionValue } from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { UNKNOWN_WRITER } from "../../../test/helpers/rowWriters";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { DocumentRowDetail } from "./DocumentRowDetail";
import {
  type DocumentRowNavigation,
  DocumentRowPlace,
  useDocumentRowPlace,
} from "./DocumentRowPlace";
import { useStructuredDocumentEditAction } from "./structured/StructuredDocument";

afterEach(cleanup);

const ROW_IDS = ["row-1", "row-2"];

/** A document of two rows, with an entry being typed. */
function TestDocument() {
  const { openRow, openRowId } = useDocumentRowPlace();
  const [draft, setDraft] = useState("");
  useStructuredDocumentEditAction({
    disabled: false,
    id: "edit",
    isEditing: false,
    onToggleEditing: () => undefined,
  });
  return (
    <>
      <input
        aria-label="Draft"
        onChange={(event) => setDraft(event.target.value)}
        value={draft}
      />
      {ROW_IDS.map((rowId) => (
        <button
          key={rowId}
          onClick={(event) => openRow(rowId, event.currentTarget)}
          type="button"
        >
          {rowId}
        </button>
      ))}
      {openRowId && ROW_IDS.includes(openRowId) ? (
        <DocumentRowDetail
          createdAt=""
          createdBy={UNKNOWN_WRITER}
          currentAuthorId={null}
          fields={[]}
          title={`Detail of ${openRowId}`}
          updatedAt=""
          updatedBy={UNKNOWN_WRITER}
        />
      ) : null}
    </>
  );
}

function BackProbe() {
  const back = useWindowBackActionValue();
  return back ? (
    <button onClick={back.onClick} type="button">
      {back.label}
    </button>
  ) : (
    <output>Host's Back</output>
  );
}

function documentOn(navigation?: DocumentRowNavigation) {
  return (
    <WithWindowToolbar>
      <BackProbe />
      <DocumentRowPlace navigation={navigation}>
        <TestDocument />
      </DocumentRowPlace>
    </WithWindowToolbar>
  );
}

function routed(openRowId: string | null): DocumentRowNavigation {
  return {
    backLabel: null,
    closeRow: () => undefined,
    openRow: () => undefined,
    openRowId,
  };
}

test("a row opened in a document leaves the entry being typed as it was", () => {
  const view = render(<StrictMode>{documentOn()}</StrictMode>);
  fireEvent.change(view.getByLabelText("Draft"), { target: { value: "82" } });
  expect(view.getByRole("button", { name: /^Toolbar/u })).toBeTruthy();
  const opener = view.getByRole("button", { name: "row-2" });
  fireEvent.click(opener);
  expect(document.activeElement?.textContent).toBe("Detail of row-2");
  // The document's own actions are not for the row that stands in for it.
  expect(view.queryByRole("button", { name: /^Toolbar/u })).toBeNull();
  const back = view.getByRole("button", { name: "Back to Document" });
  expect(view.getByLabelText("Draft").getAttribute("value")).toBe("82");
  fireEvent.click(back);
  expect(document.activeElement).toBe(opener);
});

test("a host's route opens a row, and the host's Back leads out of it", () => {
  const view = render(documentOn(routed("row-1")));
  expect(view.getByRole("region", { name: "Detail of row-1" })).toBeTruthy();
  expect(view.getByRole("status").textContent).toBe("Host's Back");
  // Opened by its link, it takes no focus.
  expect(document.activeElement).toBe(document.body);
  view.rerender(documentOn(routed(null)));
  expect(view.queryByRole("region")).toBeNull();
  expect(document.activeElement).toBe(document.body);
});

test.each([null, "row-2"])(
  "a row opened again by its link, from %p, takes no focus",
  (between) => {
    const view = render(documentOn(routed(null)));
    const opener = view.getByRole("button", { name: "row-1" });
    fireEvent.click(opener);
    view.rerender(documentOn(routed("row-1")));
    expect(document.activeElement?.textContent).toBe("Detail of row-1");
    view.rerender(documentOn(routed(between)));
    expect(document.activeElement).toBe(opener);
    view.rerender(documentOn(routed("row-1")));
    expect(document.activeElement).toBe(opener);
  },
);

test("a route to a row that is not there shows the document", () => {
  const view = render(documentOn(routed("gone")));
  expect(view.queryByRole("region")).toBeNull();
  expect(view.container.querySelector(".document-row-slot:empty")).toBeTruthy();
  expect(view.getByRole("button", { name: /^Toolbar/u })).toBeTruthy();
});
