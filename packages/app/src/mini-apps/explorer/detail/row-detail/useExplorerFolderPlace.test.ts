import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { ExplorerRoute } from "../../routes";
import { useExplorerFolderPlace } from "./useExplorerFolderPlace";

afterEach(cleanup);

/** The folder's place on `route`, and the steps that leaving it takes. */
function placeOn(route: ExplorerRoute) {
  const steps: unknown[] = [];
  const { result } = renderHook(() =>
    useExplorerFolderPlace({
      folderId: "folder",
      route,
      setRoute: (nextRoute, selectedId, options) =>
        steps.push([nextRoute, selectedId, options?.replace ?? false]),
    }),
  );
  return { place: result.current, steps };
}

test("a folder's views switch like tabs, and leave no step behind", () => {
  const { place, steps } = placeOn({ view: "selection" });
  expect(place.showContents).toBe(false);
  place.setShowContents(true);
  place.setShowContents(false);
  expect(steps).toEqual([
    [{ folderPlace: { view: "contents" }, view: "selection" }, "folder", true],
    [{ view: "selection" }, "folder", true],
  ]);
  const contents: ExplorerRoute = {
    folderPlace: { view: "contents" },
    view: "selection",
  };
  expect(placeOn(contents).place.showContents).toBe(true);
});

test("a row of the folder's document opens as a step of its own", () => {
  const open: ExplorerRoute = {
    folderPlace: { rowId: "row-1", view: "row" },
    view: "selection",
  };
  const { place, steps } = placeOn(open);
  expect(place.rows.openRowId).toBe("row-1");
  expect(place.showContents).toBe(false);
  place.rows.openRow("row-2");
  place.rows.closeRow();
  expect(steps).toEqual([
    [
      { folderPlace: { rowId: "row-2", view: "row" }, view: "selection" },
      "folder",
      false,
    ],
    [{ view: "selection" }, "folder", true],
  ]);
});
