import { expect, test } from "bun:test";
import {
  IDLE_LAUNCHER_SHEET_SEARCH,
  type LauncherSheetSearchEvent,
  transitionLauncherSheetSearch,
} from "./launcherSheetSearchMachine";

function typed(query: string, sheetHeight: number | null = 400) {
  return {
    query,
    sheetHeight,
    type: "query-changed",
  } satisfies LauncherSheetSearchEvent;
}

test("a search holds the sheet height from its first keystroke", () => {
  const started = transitionLauncherSheetSearch(
    IDLE_LAUNCHER_SHEET_SEARCH,
    typed("n", 400),
  );
  expect(started).toEqual({
    lockedHeight: 400,
    query: "n",
    status: "searching",
  });
  expect(transitionLauncherSheetSearch(started, typed("no", 120))).toEqual({
    lockedHeight: 400,
    query: "no",
    status: "searching",
  });
});

test("clearing the query or closing the sheet ends the search", () => {
  const searching = transitionLauncherSheetSearch(
    IDLE_LAUNCHER_SHEET_SEARCH,
    typed("n"),
  );
  expect(transitionLauncherSheetSearch(searching, typed(""))).toBe(
    IDLE_LAUNCHER_SHEET_SEARCH,
  );
  expect(transitionLauncherSheetSearch(searching, { type: "closed" })).toBe(
    IDLE_LAUNCHER_SHEET_SEARCH,
  );
});
