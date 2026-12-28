import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../../stores/explorer/orphanedDocuments";
import type { ExplorerRoute } from "../../routes";
import { useExplorerDocumentRows } from "./useExplorerDocumentRows";

afterEach(cleanup);

const DOCUMENT = { containerId: "home", id: "document-1" };

/** The document's rows on `route`, and where opening then closing one leads. */
function rowsOn(
  route: ExplorerRoute,
  document: { containerId: string | null; id: string } = DOCUMENT,
) {
  const steps: { replace: boolean | undefined; route: ExplorerRoute }[] = [];
  const { result } = renderHook(() =>
    useExplorerDocumentRows({
      document,
      route,
      setRoute: (nextRoute, _selectedId, options) =>
        steps.push({ replace: options?.replace, route: nextRoute }),
    }),
  );
  result.current.openRow("row-2");
  result.current.closeRow();
  return { openRowId: result.current.openRowId, steps };
}

function documentRoute(containerId: string, rowId?: string): ExplorerRoute {
  return {
    containerId,
    localId: "document-1",
    ...(rowId ? { rowId } : {}),
    view: "document-selection",
  };
}

test("a row opens as a step of its own, and closing it leaves no step", () => {
  // The document was opened from a folder that it is linked to.
  expect(rowsOn(documentRoute("linked", "row-1"))).toEqual({
    openRowId: "row-1",
    steps: [
      { replace: undefined, route: documentRoute("linked", "row-2") },
      { replace: true, route: documentRoute("linked") },
    ],
  });
});

test.each([
  { container: "home", document: DOCUMENT },
  {
    container: EXPLORER_ORPHANED_DOCUMENTS_ID,
    document: { ...DOCUMENT, containerId: null },
  },
])(
  "a document that its route does not name opens rows in $container",
  ({ container, document }) => {
    const { openRowId, steps } = rowsOn({ view: "selection" }, document);
    expect(openRowId).toBeNull();
    expect(steps[0]?.route).toEqual(documentRoute(container, "row-2"));
  },
);

test("another document's open row is not this one's", () => {
  const other = { ...DOCUMENT, id: "document-2" };
  expect(rowsOn(documentRoute("home", "row-1"), other).openRowId).toBeNull();
});
