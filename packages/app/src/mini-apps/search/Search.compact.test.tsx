import { afterEach, expect, test } from "bun:test";
import type { DocumentIndexState } from "@tearleads/client-sdk";
import {
  useWindowStatusBarRegistration,
  WindowStatusBarProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { type ComponentProps, useRef } from "react";
import { SearchQueryInput } from "../shared/search/SearchQueryInput";
import type { SearchQueryState } from "../shared/search/searchQueryMachine";
import { useSearchKeyboardDismiss } from "./hooks/useSearchKeyboardDismiss";
import { getSearchFilterSummary, SEARCH_LABELS } from "./labels";
import { SearchStatusBar } from "./results/SearchStatusBar";
import {
  ALL_DOCUMENT_TYPES_FILTER,
  FOLDER_ITEM_TYPE_FILTER,
  SearchToolbar,
} from "./results/SearchToolbar";

afterEach(cleanup);

const ignore = () => undefined;

function toolbar(overrides: Partial<ComponentProps<typeof SearchToolbar>>) {
  return (
    <SearchToolbar
      compact
      currentFolderName="Work"
      documentKindFilter={ALL_DOCUMENT_TYPES_FILTER}
      folderOptions={[{ icon: null, id: "work-folder", label: "Work" }]}
      hasQuery
      includeSubfolders
      includeTrash={false}
      onChangeDocumentKindFilter={ignore}
      onChangeIncludeSubfolders={ignore}
      onChangeIncludeTrash={ignore}
      onChangeQuery={ignore}
      onChangeScopeKind={ignore}
      onChangeSelectedFolderId={ignore}
      query="budget"
      scopeKind="global"
      selectedFolderId="work-folder"
      totalCount={3}
      {...overrides}
    />
  );
}

test("the phone toolbar is the query and a button that shows the filters", () => {
  const view = render(toolbar({}));
  const filters = view.getByRole("button", {
    name: SEARCH_LABELS.filtersButtonLabel,
  });

  expect(view.getByRole("searchbox")).toBeTruthy();
  expect(filters.getAttribute("aria-expanded")).toBe("false");
  expect(filters.hasAttribute("aria-controls")).toBe(false);
  expect(
    view.queryByRole("group", { name: SEARCH_LABELS.scopeGroupLabel }),
  ).toBeNull();
  // At the defaults there is nothing to say, so no line is spent saying it,
  // and the results' own header counts the matches.
  expect(view.container.querySelector(".search-filter-summary")).toBeNull();
  expect(view.queryByText("3 matches")).toBeNull();

  fireEvent.click(filters);
  expect(filters.getAttribute("aria-expanded")).toBe("true");
  const controls = document.getElementById(
    filters.getAttribute("aria-controls") ?? "",
  );
  expect(
    controls?.contains(
      view.getByRole("group", { name: SEARCH_LABELS.scopeGroupLabel }),
    ),
  ).toBe(true);
  expect(view.getByLabelText(SEARCH_LABELS.includeTrashLabel)).toBeTruthy();
  expect(
    view.getByRole("combobox", {
      name: SEARCH_LABELS.documentTypeFilterLabel,
    }),
  ).toBeTruthy();

  fireEvent.click(filters);
  expect(
    view.queryByRole("group", { name: SEARCH_LABELS.scopeGroupLabel }),
  ).toBeNull();
});

test("hidden filters that are not at their defaults are summed up in a line", () => {
  const view = render(
    toolbar({
      documentKindFilter: FOLDER_ITEM_TYPE_FILTER,
      includeSubfolders: false,
      scopeKind: "folder",
    }),
  );
  const summary = () =>
    view.container.querySelector(".search-filter-summary")?.textContent;

  expect(summary()).toBe("In Work · No subfolders · Folder");
  // The controls say it themselves once they are showing.
  fireEvent.click(
    view.getByRole("button", { name: SEARCH_LABELS.filtersButtonLabel }),
  );
  expect(summary()).toBeUndefined();
});

test("the filter summary covers only the filters the scope applies", () => {
  const defaults = {
    documentTypeLabel: null,
    folderName: "Work",
    includeSubfolders: true,
    includeTrash: false,
    scopeKind: "global",
  } as const;

  expect(getSearchFilterSummary(defaults)).toBeNull();
  // Subfolders mean nothing across all folders, nor Trash inside one.
  expect(
    getSearchFilterSummary({ ...defaults, includeSubfolders: false }),
  ).toBeNull();
  expect(getSearchFilterSummary({ ...defaults, includeTrash: true })).toBe(
    "Trash included",
  );
  expect(
    getSearchFilterSummary({
      ...defaults,
      includeTrash: true,
      scopeKind: "folder",
    }),
  ).toBe("In Work");
});

const READY: DocumentIndexState = {
  indexedCount: 4,
  status: "ready",
  totalCount: 4,
};
const INDEXING: DocumentIndexState = {
  indexedCount: 1,
  status: "indexing",
  totalCount: 4,
};

function StatusBarOutlet() {
  const registration = useWindowStatusBarRegistration();
  return registration ? (
    <div data-testid="status-bar">{registration.content}</div>
  ) : null;
}

function statusBar(params: {
  readonly backfillState: DocumentIndexState;
  readonly compact: boolean;
  readonly unhydratedDocumentCount: number;
}) {
  const queryState: SearchQueryState = {
    status: "idle",
    unhydratedDocumentCount: params.unhydratedDocumentCount,
  };
  return (
    <WindowStatusBarProvider>
      <SearchStatusBar
        backfillState={params.backfillState}
        compact={params.compact}
        queryState={queryState}
      />
      <StatusBarOutlet />
    </WindowStatusBarProvider>
  );
}

test("a phone gives the status bar a line only while it has something to show", () => {
  const view = render(
    statusBar({
      backfillState: READY,
      compact: true,
      unhydratedDocumentCount: 0,
    }),
  );
  expect(view.queryByTestId("status-bar")).toBeNull();

  view.rerender(
    statusBar({
      backfillState: INDEXING,
      compact: true,
      unhydratedDocumentCount: 0,
    }),
  );
  expect(view.getByTestId("status-bar").textContent).toContain(
    "Indexing 1 of 4",
  );

  view.rerender(
    statusBar({
      backfillState: READY,
      compact: true,
      unhydratedDocumentCount: 2,
    }),
  );
  expect(view.getByTestId("status-bar").textContent).toContain(
    "2 synced documents are not downloaded locally yet",
  );

  view.rerender(
    statusBar({
      backfillState: READY,
      compact: true,
      unhydratedDocumentCount: 0,
    }),
  );
  expect(view.queryByTestId("status-bar")).toBeNull();

  // Everywhere else the empty bar holds its place.
  view.rerender(
    statusBar({
      backfillState: READY,
      compact: false,
      unhydratedDocumentCount: 0,
    }),
  );
  expect(view.getByTestId("status-bar").textContent).toBe("");
});

function KeyboardHarness(props: {
  readonly keyboard: "closed" | "open";
  readonly onSubmit: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dismiss = useSearchKeyboardDismiss({
    inputRef,
    submitQuery: props.onSubmit,
  });
  return (
    <section data-keyboard={props.keyboard}>
      <div {...dismiss.touchHandlers}>
        <div className="search-toolbar">
          <SearchQueryInput
            ariaLabel="Search documents"
            inputRef={inputRef}
            onChangeQuery={ignore}
            onSubmit={dismiss.onSubmitQuery}
            placeholder="Search"
            query="budget"
          />
        </div>
        <div data-testid="results">Results</div>
      </div>
    </section>
  );
}

function dragUp(element: Element, distance: number): void {
  fireEvent.touchStart(element, { touches: [{ clientX: 50, clientY: 300 }] });
  fireEvent.touchMove(element, {
    touches: [{ clientX: 50, clientY: 300 - distance }],
  });
}

test("the Search key and a drag on the results put the software keyboard away", () => {
  let submitted = 0;
  const view = render(
    <KeyboardHarness keyboard="open" onSubmit={() => submitted++} />,
  );
  const input = view.getByRole("searchbox");
  expect(input.getAttribute("enterkeyhint")).toBe("search");

  input.focus();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(submitted).toBe(1);
  expect(document.activeElement).not.toBe(input);

  // Dragging the caret through the query is still typing.
  input.focus();
  dragUp(input, 60);
  expect(document.activeElement).toBe(input);
  // A tap on a result wobbles, and must not move the result it is on.
  dragUp(view.getByTestId("results"), 4);
  expect(document.activeElement).toBe(input);
  dragUp(view.getByTestId("results"), 60);
  expect(document.activeElement).not.toBe(input);
});

test("a hardware keyboard keeps focus in the query", () => {
  let submitted = 0;
  const view = render(
    <KeyboardHarness keyboard="closed" onSubmit={() => submitted++} />,
  );
  const input = view.getByRole("searchbox");

  input.focus();
  fireEvent.keyDown(input, { key: "Enter" });
  dragUp(view.getByTestId("results"), 60);
  expect(submitted).toBe(1);
  expect(document.activeElement).toBe(input);
});
