/**
 * The launcher sheet's search. Idle shows every tile; once the user types,
 * the sheet holds the height it had then, so the field stays put while the
 * matches narrow, until the query is cleared or the sheet closes.
 */
export type LauncherSheetSearchState =
  | { status: "idle" }
  | { status: "searching"; lockedHeight: number | null; query: string };

export type LauncherSheetSearchEvent =
  | { type: "closed" }
  | {
      type: "query-changed";
      query: string;
      /** The sheet's height now, which a search that starts holds. */
      sheetHeight: number | null;
    };

export const IDLE_LAUNCHER_SHEET_SEARCH: LauncherSheetSearchState = {
  status: "idle",
};

export function transitionLauncherSheetSearch(
  state: LauncherSheetSearchState,
  event: LauncherSheetSearchEvent,
): LauncherSheetSearchState {
  switch (event.type) {
    case "closed":
      return IDLE_LAUNCHER_SHEET_SEARCH;
    case "query-changed":
      if (event.query === "") {
        return IDLE_LAUNCHER_SHEET_SEARCH;
      }
      return {
        lockedHeight:
          state.status === "searching" ? state.lockedHeight : event.sheetHeight,
        query: event.query,
        status: "searching",
      };
  }
}

export function launcherSheetSearchQuery(
  state: LauncherSheetSearchState,
): string {
  return state.status === "searching" ? state.query : "";
}
