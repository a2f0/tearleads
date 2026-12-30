/*
 * Where a page of tabs is open: Get Info of a folder or a document, and a sync
 * lane. A place is one of its tabs, or a row of the table on that tab.
 */
const EXPLORER_INFO_PAGES = {
  "container-info": {
    tableTabs: ["security", "sync"],
    tabs: ["general", "icon", "attribution", "sharing", "security", "sync"],
  },
  "document-info": {
    tableTabs: ["attribution", "blobs"],
    tabs: ["general", "icon", "attribution", "links", "blobs", "security"],
  },
  "sync-lane-detail": {
    tableTabs: [],
    tabs: ["general", "timing", "progress", "coordinator"],
  },
} as const;

type ExplorerInfoPages = typeof EXPLORER_INFO_PAGES;
export type ExplorerInfoView = keyof ExplorerInfoPages;
export type ExplorerInfoTabOf<View extends ExplorerInfoView> =
  ExplorerInfoPages[View]["tabs"][number];
export type ExplorerInfoTab = ExplorerInfoTabOf<ExplorerInfoView>;

export interface ExplorerInfoPlace {
  /** The row open in its table's stead, by the key its table gives it. */
  readonly rowKey: string | null;
  readonly tab: ExplorerInfoTab;
}

/** Where the open page of tabs is, which its route names, and how to move. */
export interface ExplorerInfoNavigation {
  /** Returns to the open row's table, in its stead, as for a row that is gone. */
  readonly closeInfoRow: () => void;
  readonly openInfoRow: (rowKey: string) => void;
  readonly place: ExplorerInfoPlace;
  readonly selectInfoTab: (tab: ExplorerInfoTab) => void;
}

/** Where every page opens. A route leaves it out, and so does its path. */
export const FIRST_EXPLORER_INFO_PLACE: ExplorerInfoPlace = {
  rowKey: null,
  tab: "general",
};

/** The place a path names on a page, or undefined for where the page opens. */
export function parseExplorerInfoPlace(
  view: ExplorerInfoView,
  tabSegment: string | null | undefined,
  rowKey: string | null | undefined,
): ExplorerInfoPlace | undefined {
  const page: {
    readonly tableTabs: ReadonlyArray<ExplorerInfoTab>;
    readonly tabs: ReadonlyArray<ExplorerInfoTab>;
  } = EXPLORER_INFO_PAGES[view];
  const tab = page.tabs.find((candidate) => candidate === tabSegment);
  if (!tab || tab === FIRST_EXPLORER_INFO_PLACE.tab) {
    return undefined;
  }
  return {
    rowKey: (page.tableTabs.includes(tab) && rowKey) || null,
    tab,
  };
}

export function formatExplorerInfoPlace(
  place: ExplorerInfoPlace | undefined,
): ReadonlyArray<string> {
  if (!place || place.tab === FIRST_EXPLORER_INFO_PLACE.tab) {
    return [];
  }
  return place.rowKey === null ? [place.tab] : [place.tab, place.rowKey];
}
