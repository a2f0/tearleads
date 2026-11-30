import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
  type DocumentSearchInput,
  type DocumentSearchResult,
  defaultContainerContentsPersistence,
  defaultDocumentsPersistence,
  initializeStoredDocumentKind,
  Tearleads,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { WindowStateProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../document-types/projectors";
import { AppNavigationProvider } from "../../navigation/AppNavigationProvider";
import * as DatabaseProvider from "../../providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { Search } from "./Search";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

async function seedRoadmapNote(execSql: ExecSql) {
  const doc = await createDocument("search-real-sdk-peer");
  try {
    initializeStoredDocumentKind(doc, "note");
    doc
      .getText("text")
      .insert(0, "Quarterly Roadmap\nShip hybrid search with SN994411");
    doc.commit();
    const version = encodeVersionVector(doc);
    await defaultDocumentsPersistence.createDocumentWithHistoryCheckpoint(
      execSql,
      {
        accessEpoch: 1,
        containerId: "folder-root",
        documentId: null,
        documentKind: "note",
        id: "doc-roadmap",
        snapshotEndVersion: version,
        text: "Quarterly Roadmap",
        title: "Quarterly Roadmap",
      },
      {
        endVersionVector: version,
        snapshot: bytesToBase64(exportFullHistorySnapshot(doc)),
      },
      { updatedAt: "2026-01-02T00:00:00.000Z" },
      async () => undefined,
    );
  } finally {
    doc.free();
  }
}

async function createRealSearchFixture(
  dbName: string,
  options?: { readonly includeRoadmapDoc?: boolean },
) {
  const database = await createTestExecSql(dbName);
  const execSql = database.execSql as ExecSql;
  const sdk = new Tearleads({
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { execSql, id: dbName },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  });
  await defaultContainerContentsPersistence.ensureSchema(execSql);
  await defaultDocumentsPersistence.ensureSchema(execSql);
  await defaultContainerContentsPersistence.saveContainer(
    execSql,
    {
      effectiveAccessLevel: "admin",
      icon: null,
      id: "folder-root",
      metadataDocumentId: null,
      name: "Home",
      organizationId: "org-1",
      parentId: null,
      systemSlot: null,
    },
    null,
    { localUpdatedAt: "2026-01-01T00:00:00.000Z" },
  );
  if (options?.includeRoadmapDoc) {
    await seedRoadmapNote(execSql);
  }
  sdk.session.setContext({
    containerId: "folder-root",
    organizationId: "org-1",
  });
  sdk.deviceFirst
    .open()
    .view.updateRuntime(sdk.containerContents.workflowRuntime());

  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const runtimeInput = sdk.runtime.input();
  const runtimeSnapshot = {
    ...runtimeInput,
    auth: { ...runtimeInput.auth, authToken: null, organizationId: "org-1" },
    infra: { ...runtimeInput.infra, dbId: dbName, dbStatus: "ready" as const },
    util: {
      ...runtimeInput.util,
      logError: (message: string, error?: unknown) => {
        loggedErrors.push({ error, message });
      },
    },
  };
  activeSpies.push(
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      waitingForAnotherTab: false,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as unknown as ReturnType<
      typeof SystemBootstrapProvider.useSystemBootstrap
    >),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
      runtimeSnapshot as unknown as ReturnType<
        typeof TearleadsProvider.useTearleadsRuntime
      >,
    ),
  );

  return { database, loggedErrors, sdk };
}

function renderSearchApp() {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
  window.history.replaceState(null, "", "/app/search");
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <Search />
        </MiniAppBusProvider>
      </AppNavigationProvider>
    </WindowStateProvider>,
  );
}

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

describe("Search mini-app real Tearleads SDK integration", () => {
  test("mounts, backfills, and searches against a real Tearleads ContainerContentsService instance", async () => {
    const { database, loggedErrors, sdk } = await createRealSearchFixture(
      "search-mini-app-real-sdk",
      { includeRoadmapDoc: true },
    );
    let view: ReturnType<typeof render> | null = null;
    try {
      view = renderSearchApp();
      const input = view.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "994411" } });

      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      fireEvent.change(input, { target: { value: "" } });
      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).toBeNull();
      });

      fireEvent.click(view.getByRole("button", { name: /Current folder/ }));
      fireEvent.change(input, { target: { value: "Roadmap" } });
      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });
      expect(loggedErrors).toEqual([]);
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
    }
  });

  test("Escape from a focused result clears the query and returns to the search box", async () => {
    const { database, sdk } = await createRealSearchFixture(
      "search-mini-app-escape-from-results",
      { includeRoadmapDoc: true },
    );
    let view: ReturnType<typeof render> | null = null;
    try {
      view = renderSearchApp();
      const input = view.getByRole("searchbox") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "994411" } });
      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      fireEvent.keyDown(input, { key: "ArrowDown" });
      const result = document.activeElement;
      expect(result?.getAttribute("data-document-local-id")).toBe(
        "doc-roadmap",
      );
      if (!(result instanceof HTMLElement)) {
        throw new Error("Expected ArrowDown to focus the search result");
      }

      fireEvent.keyDown(result, { key: "Escape" });

      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(
        view.container.querySelector('[data-document-local-id="doc-roadmap"]'),
      ).toBeNull();
      expect(view.getByText("Search local documents")).toBeTruthy();

      // A toolbar control outside the results clears the query the same way.
      fireEvent.change(input, { target: { value: "994411" } });
      const scopeButton = view.getByRole("button", { name: "All folders" });
      scopeButton.focus();
      fireEvent.keyDown(scopeButton, { key: "Escape" });
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
    }
  });

  test("settles without infinite re-renders and keeps measured tall-viewport limit across matched and empty queries", async () => {
    const restoreViewport = mockViewportSize(700, 900);
    const { database, sdk } = await createRealSearchFixture(
      "search-mini-app-empty-loop",
      { includeRoadmapDoc: true },
    );
    let view: ReturnType<typeof render> | null = null;
    try {
      const nonEmptySearchCalls: Array<{
        limit?: number | undefined;
        query: string;
      }> = [];
      const originalSearchDocuments =
        sdk.containerContents.searchDocuments.bind(sdk.containerContents);
      activeSpies.push(
        spyOn(sdk.containerContents, "searchDocuments").mockImplementation(
          async (input) => {
            if (input.query.trim().length > 0) {
              nonEmptySearchCalls.push({
                limit: input.limit,
                query: input.query,
              });
            }
            return originalSearchDocuments(input);
          },
        ),
      );

      view = renderSearchApp();
      const input = view.getByRole("searchbox");

      // Populate and measure the tall viewport frame via a matched search first.
      fireEvent.change(input, { target: { value: "Roadmap" } });
      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      // Transition to a zero-match query: must settle without looping and keep
      // the measured limit (29) on subsequent zero-match and matched queries.
      nonEmptySearchCalls.length = 0;
      fireEvent.change(input, { target: { value: "no-such-document-xyz" } });
      await waitFor(() => {
        expect(view?.getByText("No matching documents")).toBeTruthy();
      });
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(nonEmptySearchCalls).toEqual([
        { limit: 29, query: "no-such-document-xyz" },
      ]);

      nonEmptySearchCalls.length = 0;
      fireEvent.change(input, { target: { value: "another-missing-query" } });
      await waitFor(() => {
        expect(nonEmptySearchCalls.length).toBe(1);
        expect(view?.getByText("No matching documents")).toBeTruthy();
      });
      expect(nonEmptySearchCalls).toEqual([
        { limit: 29, query: "another-missing-query" },
      ]);
      expect(view.queryByText(/Searching/i)).toBeNull();
    } finally {
      view?.unmount();
      restoreViewport();
      sdk.dispose();
      database.close();
    }
  });

  test("keeps the empty state and match count steady without flickering while typing or backspacing on a zero-match search", async () => {
    const { database, sdk } = await createRealSearchFixture(
      "search-mini-app-no-flicker",
    );
    let view: ReturnType<typeof render> | null = null;
    try {
      const originalSearchDocuments =
        sdk.containerContents.searchDocuments.bind(sdk.containerContents);
      const pending: Array<{
        readonly input: DocumentSearchInput;
        readonly release: () => void;
      }> = [];
      activeSpies.push(
        spyOn(sdk.containerContents, "searchDocuments").mockImplementation(
          (input) => {
            if (input.query.trim().length === 0) {
              return originalSearchDocuments(input);
            }
            return new Promise<DocumentSearchResult>((resolve, reject) => {
              pending.push({
                input,
                release: () => {
                  void originalSearchDocuments(input).then(resolve, reject);
                },
              });
            });
          },
        ),
      );

      view = renderSearchApp();
      const input = view.getByRole("searchbox");
      const initialPanel = view.container.querySelector(
        ".mini-app-state-panel",
      );
      expect(initialPanel).not.toBeNull();

      // Initial non-matching search stays on the prompt panel while in flight.
      fireEvent.change(input, { target: { value: "missing-term" } });
      await waitFor(() => expect(pending.length).toBe(1));
      expect(view.getByText("Search local documents")).toBeTruthy();
      expect(view.queryByText(/Searching/i)).toBeNull();
      expect(view.container.querySelector("table")).toBeNull();

      await act(async () => {
        pending.shift()?.release();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view?.getByText("No matching documents")).toBeTruthy();
        expect(view?.getByText("0 matches")).toBeTruthy();
      });
      const settledEmptyPanel = view.container.querySelector(
        ".mini-app-state-panel",
      );
      expect(settledEmptyPanel).toBe(initialPanel);

      // Typing more characters keeps the exact same empty panel node and "0 matches"
      // mounted while in flight instead of flashing table headers or "Searching…".
      fireEvent.change(input, { target: { value: "missing-terms" } });
      await waitFor(() => expect(pending.length).toBe(1));
      expect(view.getByText("No matching documents")).toBeTruthy();
      expect(view.getByText("0 matches")).toBeTruthy();
      expect(view.queryByText(/Searching/i)).toBeNull();
      expect(view.container.querySelector("table")).toBeNull();
      expect(view.container.querySelector(".mini-app-state-panel")).toBe(
        settledEmptyPanel,
      );

      // Backspacing while a search is still in flight keeps the surface steady too.
      fireEvent.change(input, { target: { value: "missing-term" } });
      await waitFor(() => expect(pending.length).toBe(2));
      expect(view.getByText("No matching documents")).toBeTruthy();
      expect(view.getByText("0 matches")).toBeTruthy();
      expect(view.queryByText(/Searching/i)).toBeNull();
      expect(view.container.querySelector("table")).toBeNull();
      expect(view.container.querySelector(".mini-app-state-panel")).toBe(
        settledEmptyPanel,
      );

      await act(async () => {
        while (pending.length > 0) {
          pending.shift()?.release();
        }
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view?.getByText("No matching documents")).toBeTruthy();
      });
      expect(view.container.querySelector(".mini-app-state-panel")).toBe(
        settledEmptyPanel,
      );

      // Clearing back to empty immediately restores the prompt and hides count.
      fireEvent.change(input, { target: { value: "" } });
      expect(view.getByText("Search local documents")).toBeTruthy();
      expect(view.queryByText("0 matches")).toBeNull();
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
    }
  });
});
