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
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { AppNavigationProvider } from "../../../navigation/AppNavigationProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import * as UserSystemContainersProvider from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../../bus";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

type SearchResultDeferred = {
  readonly promise: Promise<DocumentSearchResult>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: DocumentSearchResult) => void;
};

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeContainerNode(
  overrides: Partial<ContainerNode> & { id: string; name: string },
): ContainerNode {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    effectiveAccessLevel: "admin",
    icon: null,
    kind: "container",
    metadataDocumentId: null,
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
    systemSlot: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

function setupSearchMocks(options: {
  readonly containersReady: boolean;
  readonly ensureDocumentSearchIndex?: (args: {
    readonly onProgress?: (progress: {
      indexedCount: number;
      totalCount: number;
    }) => void;
    readonly signal?: AbortSignal;
  }) => Promise<{
    aborted: boolean;
    indexedCount: number;
    indexedThisRun: number;
    totalCount: number;
  }>;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly searchDocuments: (
    input: DocumentSearchInput,
  ) => Promise<DocumentSearchResult>;
}) {
  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const storeSnapshot = {
    nodes: options.nodes,
    ready: options.containersReady,
  };
  const containerStore = {
    getSnapshot: () => storeSnapshot,
    subscribe: () => () => undefined,
  };
  const domainScope = {};

  activeSpies.push(
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([
      {
        icon: "contacts",
        kind: "contacts",
        name: "Contacts",
        provisionedAtOrganizationCreation: false,
        systemSlot: "contacts-slot",
      },
      {
        icon: "trash",
        kind: "trash",
        name: "Trash",
        provisionedAtOrganizationCreation: true,
        systemSlot: "trash-slot",
      },
    ]),
  );

  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: { organizationId: "org-1" },
      infra: { dbStatus: "ready" },
      state: { domainScope, online: true },
      util: {
        logError: (message: string, error?: unknown) => {
          loggedErrors.push({ error, message });
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
  );

  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: {
        documentQueries: () => ({}),
        ensureDocumentSearchIndex:
          options.ensureDocumentSearchIndex ??
          (async () => ({
            aborted: false,
            indexedCount: 0,
            indexedThisRun: 0,
            totalCount: 0,
          })),
        searchDocuments: options.searchDocuments,
      },
      deviceFirst: {
        open: () => ({ containerStore }),
      },
      documents: {
        getDocumentAttachmentBytes: async () => null,
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );

  return { loggedErrors };
}

function renderWithSearchProviders(
  ui: React.ReactElement,
  initialPath = "/app/search",
) {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL(`http://localhost${initialPath}`);
  window.history.replaceState(null, "", initialPath);
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>{ui}</MiniAppBusProvider>
      </AppNavigationProvider>
    </WindowStateProvider>,
  );
}

describe("useSearchModel, useSearchScopeState, and useSearchIndexBackfill", () => {
  test("preserves explicit folder scope before containerStore hydrates and hides hidden system containers", async () => {
    const calls: DocumentSearchInput[] = [];
    setupSearchMocks({
      containersReady: false,
      nodes: [
        makeContainerNode({ id: "root", name: "Home", parentId: null }),
        makeContainerNode({
          id: "contacts",
          name: "Contacts",
          parentId: "root",
          systemSlot: "contacts-slot",
        }),
        makeContainerNode({
          id: "roster",
          name: "Roster Profiles",
          parentId: "root",
          systemSlot: "roster-profiles-slot",
        }),
        makeContainerNode({
          id: "unhydrated-parent",
          metadataReady: false,
          name: "Pending",
          parentId: "root",
        }),
        makeContainerNode({
          id: "child-of-unhydrated",
          name: "Hidden Child",
          parentId: "unhydrated-parent",
        }),
      ],
      searchDocuments: async (input) => {
        calls.push(input);
        return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div>
          <button onClick={() => scope.setScopeKind("folder")} type="button">
            Reclick Folder Scope
          </button>
          <div
            data-folder-ids={scope.folderOptions.map((o) => o.id).join(",")}
            data-scope={JSON.stringify(scope.searchScope)}
            data-testid="probe"
          />
        </div>
      );
    }

    const view = renderWithSearchProviders(
      <Probe />,
      "/app/search/containers/folder-work",
    );

    const probe = view.getByTestId("probe");
    // Before containerStore hydrates, folder scope stays pinned (never downgrades
    // to global) and recursive search waits for containersReady so Trash is known.
    expect(JSON.parse(probe.getAttribute("data-scope") ?? "{}")).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      kind: "folder",
      trashContainerIds: [],
    });
    expect(calls).toEqual([]);
    // Clicking the already-active folder scope button must not jump folders.
    fireEvent.click(view.getByRole("button", { name: "Reclick Folder Scope" }));
    expect(JSON.parse(probe.getAttribute("data-scope") ?? "{}")).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      kind: "folder",
      trashContainerIds: [],
    });
    // Roster Profiles and child-of-unhydrated must never appear in folderOptions.
    expect(probe.getAttribute("data-folder-ids")).toBe("contacts,root");
  });

  test("reconciles missing selected folder back to global once containersReady is true", async () => {
    const calls: DocumentSearchInput[] = [];
    setupSearchMocks({
      containersReady: true,
      nodes: [
        makeContainerNode({ id: "root", name: "Home", parentId: null }),
        makeContainerNode({
          id: "trash",
          name: "Trash",
          parentId: "root",
          systemSlot: "trash-slot",
        }),
        makeContainerNode({
          id: "trash-dup",
          name: "Trash",
          parentId: "root",
          systemSlot: "trash-slot",
        }),
        makeContainerNode({
          icon: "trash",
          id: "spoofed-system",
          name: "Hidden System",
          parentId: "root",
          systemSlot: "roster-profiles-slot",
        }),
      ],
      searchDocuments: async (input) => {
        calls.push(input);
        return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div
          data-scope={JSON.stringify(scope.searchScope)}
          data-testid="probe"
        />
      );
    }

    const view = renderWithSearchProviders(
      <Probe />,
      "/app/search/containers/deleted-folder",
    );

    await waitFor(() => {
      expect(
        JSON.parse(
          view.getByTestId("probe").getAttribute("data-scope") ?? "{}",
        ),
      ).toEqual({
        includeTrash: false,
        kind: "global",
        trashContainerIds: ["trash", "trash-dup"],
      });
    });
    expect(
      calls.some(
        (call) =>
          call.scope.kind === "global" &&
          call.visibleSystemSlots?.includes("contacts-slot"),
      ),
    ).toBe(true);
  });

  test("synchronously clears on empty query so superseded in-flight searches and post-unmount callbacks cannot overwrite state", async () => {
    const pendingSearches: SearchResultDeferred[] = [];
    const { loggedErrors } = setupSearchMocks({
      containersReady: true,
      nodes: [makeContainerNode({ id: "root", name: "Home" })],
      searchDocuments: (input) => {
        if (input.query === "") {
          return Promise.resolve({
            rows: [],
            totalCount: 0,
            unhydratedDocumentCount: 0,
          });
        }
        const deferred = createDeferred<DocumentSearchResult>();
        pendingSearches.push(deferred);
        return deferred.promise;
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      const model = useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <div>
          <input
            aria-label="query"
            onChange={(event) => model.setQuery(event.target.value)}
            value={model.query}
          />
          <output data-testid="status">{model.queryState.status}</output>
          <output data-testid="count">
            {model.queryState.status === "ready"
              ? model.queryState.totalCount
              : -1}
          </output>
        </div>
      );
    }

    const view = renderWithSearchProviders(<Probe />);
    fireEvent.change(view.getByLabelText("query"), {
      target: { value: "budget" },
    });

    await waitFor(() => {
      expect(pendingSearches.length).toBe(1);
    });
    expect(view.getByTestId("status").textContent).toBe("searching");

    // Clearing the query synchronously returns to idle; late resolution of the
    // superseded in-flight search must be ignored.
    fireEvent.change(view.getByLabelText("query"), { target: { value: "" } });
    expect(view.getByTestId("status").textContent).toBe("idle");

    await act(async () => {
      pendingSearches[0]?.resolve({
        rows: [],
        totalCount: 99,
        unhydratedDocumentCount: 0,
      });
      await Promise.resolve();
    });
    expect(view.getByTestId("status").textContent).toBe("idle");
    expect(view.getByTestId("count").textContent).toBe("-1");

    // Start another query and unmount before it rejects: error must not log.
    fireEvent.change(view.getByLabelText("query"), {
      target: { value: "invoice" },
    });
    await waitFor(() => {
      expect(pendingSearches.length).toBe(2);
    });
    view.unmount();

    await act(async () => {
      pendingSearches[1]?.reject(new Error("late failure after unmount"));
      await Promise.resolve();
    });
    expect(loggedErrors).toEqual([]);
  });

  test("skips redundant queries when limit changes on an already-covered result set and refetches when more rows exist", async () => {
    const calls: DocumentSearchInput[] = [];
    let totalCount = 0;
    const baseRow = {
      containerId: "root",
      documentId: null,
      documentKind: "note",
      linkedContainerCount: 1,
      matchSource: "word" as const,
      snippet: null,
      syncState: syncedContainerDocumentObjectSyncState,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    setupSearchMocks({
      containersReady: true,
      nodes: [makeContainerNode({ id: "root", name: "Home" })],
      searchDocuments: async (input) => {
        if (input.query.trim().length > 0) calls.push(input);
        const count = Math.min(totalCount, input.limit ?? 24);
        const rows = Array.from({ length: count }, (_, index) => ({
          ...baseRow,
          localId: `doc-${index}`,
          title: `Doc ${index}`,
          titleSegments: [{ highlighted: false, text: `Doc ${index}` }],
        }));
        return { rows, totalCount, unhydratedDocumentCount: 0 };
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
    expect(calls.length).toBe(1);

    fireEvent.click(view.getByRole("button", { name: "L29" }));
    fireEvent.click(view.getByRole("button", { name: "L24" }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.length).toBe(1);

    totalCount = 40;
    fireEvent.change(input, { target: { value: "many" } });
    await waitFor(() => {
      expect(calls.length).toBe(2);
      expect(view.getByTestId("status").textContent).toBe("ready");
    });

    fireEvent.click(view.getByRole("button", { name: "L30" }));
    await waitFor(() => expect(calls.length).toBe(3));
    expect(calls[2]?.limit).toBe(30);
  });
});
