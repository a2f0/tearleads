import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSearchInput,
  type DocumentSearchResult,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import { createFakeDocumentIndexes } from "../../../../test/helpers/fakeDocumentIndexes";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import * as UserSystemContainersProvider from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../../shared/bus/bus";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

type SearchResultDeferred = {
  readonly promise: Promise<DocumentSearchResult>;
  readonly resolve: (value: DocumentSearchResult) => void;
};

function createDeferred(): SearchResultDeferred {
  let resolve!: (value: DocumentSearchResult) => void;
  const promise = new Promise<DocumentSearchResult>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const ROOT_NODE: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

function mockSearchRuntime(
  searchDocuments: (
    input: DocumentSearchInput,
  ) => Promise<DocumentSearchResult>,
) {
  const storeSnapshot = { nodes: [ROOT_NODE], ready: true };
  const containerStore = {
    getSnapshot: () => storeSnapshot,
    subscribe: () => () => undefined,
  };
  const domainScope = {};

  activeSpies.push(
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
  );
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: { organizationId: "org-1" },
      infra: { dbStatus: "ready" },
      state: { domainScope, online: true },
      util: { logError: () => undefined },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
  );
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: {
        documentQueries: () => ({}),
        searchDocuments,
      },
      deviceFirst: {
        open: () => ({
          containerStore,
          documentIndexes: createFakeDocumentIndexes(),
        }),
      },
      documents: { getDocumentAttachmentBytes: async () => null },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
}

describe("useSearchModel window coverage", () => {
  test("skips redundant queries on covered windows and recovers if limit drops while an expansion is in flight", async () => {
    const calls: DocumentSearchInput[] = [];
    let totalCount = 0;
    let holdLimit30: SearchResultDeferred | null = null;
    const makeResult = (limit: number): DocumentSearchResult => ({
      rows: Array.from({ length: Math.min(totalCount, limit) }, (_, index) => ({
        containerId: "root",
        documentId: null,
        documentKind: "note",
        itemKind: "document" as const,
        linkedContainerCount: 1,
        localId: `doc-${index}`,
        matchSource: "word" as const,
        snippet: null,
        syncState: syncedContainerDocumentObjectSyncState,
        title: `Doc ${index}`,
        titleSegments: [{ highlighted: false, text: `Doc ${index}` }],
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
      totalCount,
      unhydratedDocumentCount: 0,
    });
    mockSearchRuntime((input) => {
      if (input.query.trim().length > 0) calls.push(input);
      if (input.limit === 30) {
        holdLimit30 = createDeferred();
        return holdLimit30.promise;
      }
      return Promise.resolve(makeResult(input.limit ?? 24));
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

    const happyDomWindow = window as typeof window & {
      happyDOM?: { setURL: (url: string) => void };
    };
    happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
    window.history.replaceState(null, "", "/app/search");
    const view = render(
      <WindowStateProvider>
        <AppNavigationTestProvider
          launcher={{ apps: createMiniApps(() => null) }}
          mode="routed"
        >
          <MiniAppBusProvider>
            <Probe />
          </MiniAppBusProvider>
        </AppNavigationTestProvider>
      </WindowStateProvider>,
    );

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
