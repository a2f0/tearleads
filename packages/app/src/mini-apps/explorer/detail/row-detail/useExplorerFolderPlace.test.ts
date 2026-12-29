import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { ExplorerFolderPlace, ExplorerRoute } from "../../routes";
import { useExplorerFolderPlace } from "./useExplorerFolderPlace";

afterEach(cleanup);

const FOLDER: ExplorerRoute = { view: "selection" };
const CONTENTS = folderRoute({ containerId: "folder", view: "contents" });
const ROW = folderRoute({ containerId: "folder", rowId: "row-1", view: "row" });

function folderRoute(folderPlace: ExplorerFolderPlace): ExplorerRoute {
  return { folderPlace, view: "selection" };
}

/** The folder's place on `route`, and the steps that leaving it takes. */
function placeOn(route: ExplorerRoute, folderId = "folder") {
  const steps: unknown[] = [];
  const { result } = renderHook(() =>
    useExplorerFolderPlace({
      folderId,
      route,
      setRoute: (nextRoute, selectedId, options) =>
        steps.push([nextRoute, selectedId, options?.replace ?? false]),
    }),
  );
  return { place: result.current, steps };
}

test("a folder's views switch like tabs, and leave no step behind", () => {
  const document = placeOn(FOLDER);
  expect(document.place.showContents).toBe(false);
  document.place.setShowContents(false);
  document.place.setShowContents(true);
  expect(document.steps).toEqual([[CONTENTS, "folder", true]]);

  const contents = placeOn(CONTENTS);
  expect(contents.place.showContents).toBe(true);
  contents.place.setShowContents(true);
  contents.place.setShowContents(false);
  expect(contents.steps).toEqual([[FOLDER, "folder", true]]);
});

test("a row of the folder's document opens as a step of its own", () => {
  const { place, steps } = placeOn(FOLDER);
  expect(place.rows.openRowId).toBeNull();
  place.rows.openRow("row-1");
  expect(steps).toEqual([[ROW, "folder", false]]);

  const row = placeOn(ROW);
  expect(row.place.rows.openRowId).toBe("row-1");
  expect(row.place.showContents).toBe(false);
  row.place.rows.closeRow();
  expect(row.steps).toEqual([[FOLDER, "folder", true]]);
});

test("switching views from an open row is a step that Back returns from", () => {
  const { place, steps } = placeOn(ROW);
  place.setShowContents(false);
  place.setShowContents(true);
  expect(steps).toEqual([
    [FOLDER, "folder", false],
    [CONTENTS, "folder", false],
  ]);
});

test("another folder's place is not this one's", () => {
  expect(placeOn(CONTENTS, "other").place.showContents).toBe(false);
  expect(placeOn(ROW, "other").place.rows.openRowId).toBeNull();
});
