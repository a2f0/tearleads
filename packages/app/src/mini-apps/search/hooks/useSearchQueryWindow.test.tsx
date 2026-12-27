import { afterEach, describe, expect, test } from "bun:test";
import type {
  DocumentSearchInput,
  DocumentSearchResult,
} from "@tearleads/client-sdk";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { makeSearchDocumentRow } from "../../../../test/helpers/search/searchResultFixtures";
import {
  createDeferred,
  createSpyCleanup,
  type Deferred,
  renderWithSearchProviders,
  setupMockSearchRuntime,
} from "../../../../test/helpers/search/searchTestHarness";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

const spies = createSpyCleanup({ resetHistory: true });

afterEach(() => spies.reset());

describe("useSearchModel window coverage", () => {
  test("skips redundant queries on covered windows and recovers if limit drops while an expansion is in flight", async () => {
    const calls: DocumentSearchInput[] = [];
    let totalCount = 0;
    let holdLimit30: Deferred<DocumentSearchResult> | null = null;
    const makeResult = (limit: number): DocumentSearchResult => ({
      rows: Array.from({ length: Math.min(totalCount, limit) }, (_, index) =>
        makeSearchDocumentRow({
          containerId: "root",
          documentId: null,
          localId: `doc-${index}`,
          title: `Doc ${index}`,
          titleSegments: [{ highlighted: false, text: `Doc ${index}` }],
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      ),
      totalCount,
      unhydratedDocumentCount: 0,
    });
    setupMockSearchRuntime(spies, {
      searchDocuments: (input) => {
        if (input.query.trim().length > 0) calls.push(input);
        if (input.limit === 30) {
          holdLimit30 = createDeferred<DocumentSearchResult>();
          return holdLimit30.promise;
        }
        return Promise.resolve(makeResult(input.limit ?? 24));
      },
    });

    function Probe() {
      const [limit, setLimit] = useState(24);
      const scope = useSearchScopeState();
      const model = useSearchModel({ limit, offset: 0, scope });
      return (
        <div>
          <input
            aria-label="query"
            onChange={(event) => model.setQuery(event.target.value)}
            value={model.query}
          />
          <button onClick={() => setLimit(29)} type="button">
            L29
          </button>
          <button onClick={() => setLimit(24)} type="button">
            L24
          </button>
          <button onClick={() => setLimit(30)} type="button">
            L30
          </button>
          <output data-testid="status">{model.queryState.status}</output>
        </div>
      );
    }

    const view = renderWithSearchProviders(<Probe />);

    const input = view.getByLabelText("query");
    fireEvent.change(input, { target: { value: "nomatch" } });
    await waitFor(() =>
      expect(view.getByTestId("status").textContent).toBe("ready"),
    );
    fireEvent.click(view.getByRole("button", { name: "L29" }));
    fireEvent.click(view.getByRole("button", { name: "L24" }));
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.length).toBe(1);

    // Resolve 24 of 40, expand to 30 (stays pending), then drop back to 24
    // before the 30-row search resolves: must recover to ready, not stall.
    totalCount = 40;
    fireEvent.change(input, { target: { value: "many" } });
    await waitFor(() => {
      expect(calls.length).toBe(2);
      expect(view.getByTestId("status").textContent).toBe("ready");
    });

    fireEvent.click(view.getByRole("button", { name: "L30" }));
    await waitFor(() => expect(calls.length).toBe(3));
    expect(view.getByTestId("status").textContent).toBe("searching");

    fireEvent.click(view.getByRole("button", { name: "L24" }));
    await waitFor(() => {
      expect(calls.length).toBe(4);
      expect(view.getByTestId("status").textContent).toBe("ready");
    });
    expect(calls[3]?.limit).toBe(24);
    await act(async () => {
      holdLimit30?.resolve(makeResult(30));
      await Promise.resolve();
    });
    expect(view.getByTestId("status").textContent).toBe("ready");
  });
});
