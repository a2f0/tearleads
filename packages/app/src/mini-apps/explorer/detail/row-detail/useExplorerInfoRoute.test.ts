import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type {
  ExplorerInfoNavigation,
  ExplorerInfoPlace,
} from "../../model/explorerInfoPlace";
import type { ExplorerRoute } from "../../routes";
import { useExplorerInfoRoute } from "./useExplorerInfoRoute";

afterEach(cleanup);

const GENERAL: ExplorerInfoPlace = { rowKey: null, tab: "general" };
const SECURITY: ExplorerInfoPlace = { rowKey: null, tab: "security" };
const SECURITY_ROW: ExplorerInfoPlace = {
  rowKey: "container-0",
  tab: "security",
};

function folderInfo(place?: ExplorerInfoPlace): ExplorerRoute {
  return place
    ? { containerId: "container-1", place, view: "container-info" }
    : { containerId: "container-1", view: "container-info" };
}

/** Where one step from `route` leads, and whether Back returns from it. */
function step(
  route: ExplorerRoute,
  move: (navigation: ExplorerInfoNavigation) => void,
) {
  const steps: { replace: boolean | undefined; route: ExplorerRoute }[] = [];
  const { result } = renderHook(() =>
    useExplorerInfoRoute(route, (nextRoute, _selectedId, options) =>
      steps.push({ replace: options?.replace, route: nextRoute }),
    ),
  );
  move(result.current);
  return { place: result.current.place, steps };
}

test("a page of tabs opens on its first tab, and other pages have none open", () => {
  expect(step(folderInfo(), () => undefined).place).toEqual(GENERAL);
  expect(step({ view: "sync-lanes" }, () => undefined).place).toEqual(GENERAL);
  expect(
    step({ view: "sync-lanes" }, ({ openInfoRow }) => openInfoRow("row")).steps,
  ).toEqual([{ replace: false, route: { view: "sync-lanes" } }]);
});

test("another tab replaces the one open, and the open one stays", () => {
  expect(
    step(folderInfo(), ({ selectInfoTab }) => selectInfoTab("security")).steps,
  ).toEqual([{ replace: true, route: folderInfo(SECURITY) }]);
  expect(
    step(folderInfo(SECURITY), ({ selectInfoTab }) => selectInfoTab("security"))
      .steps,
  ).toEqual([]);
});

test("Back returns from an open row, and to it once a tab has left it", () => {
  expect(
    step(folderInfo(SECURITY), ({ openInfoRow }) => openInfoRow("container-0"))
      .steps,
  ).toEqual([{ replace: false, route: folderInfo(SECURITY_ROW) }]);
  for (const tab of ["security", "sync"] as const) {
    expect(
      step(folderInfo(SECURITY_ROW), ({ selectInfoTab }) => selectInfoTab(tab))
        .steps,
    ).toEqual([{ replace: false, route: folderInfo({ rowKey: null, tab }) }]);
  }
});

test("a row that closes is not left behind for Back", () => {
  expect(
    step(folderInfo(SECURITY_ROW), ({ closeInfoRow }) => closeInfoRow()).steps,
  ).toEqual([{ replace: true, route: folderInfo(SECURITY) }]);
});
