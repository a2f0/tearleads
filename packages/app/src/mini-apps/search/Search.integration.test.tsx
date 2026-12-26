import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  act,
  fireEvent,
  type RenderResult,
  waitFor,
} from "@testing-library/react";
import { seedEngineSearchDocument } from "../../../test/helpers/realSearchSdkFixture";
import {
  queryDocumentRow,
  searchAndWaitForDocument,
  withRealSearchSdk,
} from "../../../test/helpers/search/searchShellHarness";
import {
  createSpyCleanup,
  renderStandaloneSearch,
} from "../../../test/helpers/search/searchTestHarness";
import { SEARCH_LABELS } from "./labels";

const spies = createSpyCleanup({ resetHistory: true });

afterEach(() => spies.reset());

function mockViewportSize(height: number, width: number) {
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight",
  );
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => height,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  return () => {
    if (originalClientHeight) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientHeight",
        originalClientHeight,
      );
    }
    if (originalClientWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientWidth",
        originalClientWidth,
      );
    }
  };
}

function expectSteadyNoMatchesPanel(
  view: RenderResult,
  settledEmptyPanel: Element | null,
): void {
  expect(view.getByText(SEARCH_LABELS.emptyNoMatchesTitle)).toBeTruthy();
  expect(view.getByText("0 matches")).toBeTruthy();
  expect(view.queryByText(/Searching/i)).toBeNull();
  expect(view.container.querySelector("table")).toBeNull();
  expect(view.container.querySelector(".mini-app-state-panel")).toBe(
    settledEmptyPanel,
  );
}

describe("Search mini-app real Tearleads SDK integration", () => {
  test("mounts, backfills, and searches against a real Tearleads ContainerContentsService instance", async () => {
    await withRealSearchSdk(
      "search-mini-app-real-sdk",
      spies,
      async ({ loggedErrors, setView }) => {
        const view = renderStandaloneSearch();
        setView(view);
        const input = view.getByRole("searchbox");
        await searchAndWaitForDocument(view, "994411", "doc-roadmap");

        fireEvent.change(input, { target: { value: "" } });
        await waitFor(() => {
          expect(queryDocumentRow(view, "doc-roadmap")).toBeNull();
        });

        fireEvent.click(view.getByRole("button", { name: /Current folder/ }));
        await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");
        expect(loggedErrors).toEqual([]);
      },
      { includeRoadmapDoc: true },
    );
  });

  test("settles without infinite re-renders and keeps measured tall-viewport limit across matched and empty queries", async () => {
    const restoreViewport = mockViewportSize(700, 900);
    try {
      await withRealSearchSdk(
        "search-mini-app-empty-loop",
        spies,
        async ({ engineClient, setView }) => {
          const nonEmptySearchCalls: Array<{
            limit?: number | undefined;
            query: string;
          }> = [];
          const originalDispatch = engineClient.dispatch.bind(engineClient);
          spies.push(
            spyOn(engineClient, "dispatch").mockImplementation(
              async (command) => {
                if (
                  command.method === "searchDocumentsDetailed" &&
                  command.options.query.trim().length > 0
                ) {
                  nonEmptySearchCalls.push({
                    limit: command.options.limit,
                    query: command.options.query,
                  });
                }
                return originalDispatch(command);
              },
            ),
          );

          const view = renderStandaloneSearch();
          setView(view);
          const input = view.getByRole("searchbox");

          // Populate and measure the tall viewport frame via a matched search first.
          await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");

          // Transition to a zero-match query: must settle without looping and keep
          // the measured limit (29) on subsequent zero-match and matched queries.
          nonEmptySearchCalls.length = 0;
          fireEvent.change(input, {
            target: { value: "no-such-document-xyz" },
          });
          await waitFor(() => {
            expect(
              view.getByText(SEARCH_LABELS.emptyNoMatchesTitle),
            ).toBeTruthy();
          });
          await act(async () => {
            await Promise.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(nonEmptySearchCalls).toEqual([
            { limit: 29, query: "no-such-document-xyz" },
          ]);

          nonEmptySearchCalls.length = 0;
          fireEvent.change(input, {
            target: { value: "another-missing-query" },
          });
          await waitFor(() => {
            expect(nonEmptySearchCalls.length).toBe(1);
            expect(
              view.getByText(SEARCH_LABELS.emptyNoMatchesTitle),
            ).toBeTruthy();
          });
          expect(nonEmptySearchCalls).toEqual([
            { limit: 29, query: "another-missing-query" },
          ]);
          expect(view.queryByText(/Searching/i)).toBeNull();
        },
        { includeRoadmapDoc: true },
      );
    } finally {
      restoreViewport();
    }
  });

  test("keeps the empty state and match count steady without flickering while typing or backspacing on a zero-match search", async () => {
    await withRealSearchSdk(
      "search-mini-app-no-flicker",
      spies,
      async ({ engineClient, setView }) => {
        const originalDispatch = engineClient.dispatch.bind(engineClient);
        const pending: Array<{
          readonly command: EngineClientCommand;
          readonly release: () => void;
        }> = [];
        spies.push(
          spyOn(engineClient, "dispatch").mockImplementation((command) => {
            if (
              command.method !== "searchDocumentsDetailed" ||
              command.options.query.trim().length === 0
            ) {
              return originalDispatch(command);
            }
            return new Promise<EngineClientCommandResult>((resolve, reject) => {
              pending.push({
                command,
                release: () => {
                  void originalDispatch(command).then(resolve, reject);
                },
              });
            });
          }),
        );

        const view = renderStandaloneSearch();
        setView(view);
        const input = view.getByRole("searchbox");
        const initialPanel = view.container.querySelector(
          ".mini-app-state-panel",
        );
        expect(initialPanel).not.toBeNull();

        // Initial non-matching search stays on the prompt panel while in flight.
        fireEvent.change(input, { target: { value: "missing-term" } });
        await waitFor(() => expect(pending.length).toBe(1));
        expect(view.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();
        expect(view.queryByText(/Searching/i)).toBeNull();
        expect(view.container.querySelector("table")).toBeNull();

        await act(async () => {
          pending.shift()?.release();
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(
            view.getByText(SEARCH_LABELS.emptyNoMatchesTitle),
          ).toBeTruthy();
          expect(view.getByText("0 matches")).toBeTruthy();
        });
        const settledEmptyPanel = view.container.querySelector(
          ".mini-app-state-panel",
        );
        expect(settledEmptyPanel).toBe(initialPanel);

        // Typing more characters keeps the exact same empty panel node and "0 matches"
        // mounted while in flight instead of flashing table headers or "Searching…".
        fireEvent.change(input, { target: { value: "missing-terms" } });
        await waitFor(() => expect(pending.length).toBe(1));
        expectSteadyNoMatchesPanel(view, settledEmptyPanel);

        // Backspacing while a search is still in flight keeps the surface steady too.
        fireEvent.change(input, { target: { value: "missing-term" } });
        await waitFor(() => expect(pending.length).toBe(2));
        expectSteadyNoMatchesPanel(view, settledEmptyPanel);

        await act(async () => {
          while (pending.length > 0) {
            pending.shift()?.release();
          }
          await Promise.resolve();
        });
        await waitFor(() => {
          expect(
            view.getByText(SEARCH_LABELS.emptyNoMatchesTitle),
          ).toBeTruthy();
        });
        expect(view.container.querySelector(".mini-app-state-panel")).toBe(
          settledEmptyPanel,
        );

        // Clearing back to empty immediately restores the prompt and hides count.
        fireEvent.change(input, { target: { value: "" } });
        expect(view.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();
        expect(view.queryByText("0 matches")).toBeNull();
      },
    );
  });

  test("finds to-do lists when typing 'todo' into the search box", async () => {
    await withRealSearchSdk(
      "search-mini-app-todo-type",
      spies,
      async ({ engineClient, setView }) => {
        await seedEngineSearchDocument(engineClient, {
          containerId: "folder-root",
          documentKind: "todo_list",
          fields: {
            description: "Milk and eggs",
            listName: "Weekend Errands",
          },
          id: "doc-todo-errands",
          text: "",
          title: "Weekend Errands",
        });

        const view = renderStandaloneSearch();
        setView(view);
        fireEvent.change(view.getByRole("searchbox"), {
          target: { value: "todo" },
        });

        await waitFor(() => {
          expect(view.getByText("Weekend Errands")).toBeTruthy();
        });
        expect(view.queryByText("Quarterly Roadmap")).toBeNull();
      },
      { includeRoadmapDoc: true },
    );
  });
});
