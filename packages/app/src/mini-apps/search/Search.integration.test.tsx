import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createMemoryBlobStore,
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
import { MiniAppBusProvider } from "../bus";
import { Search } from "./Search";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

describe("Search mini-app real Tearleads SDK integration", () => {
  test("mounts, backfills, and searches against a real Tearleads ContainerContentsService instance", async () => {
    const database = await createTestExecSql("search-mini-app-real-sdk");
    const execSql = database.execSql as ExecSql;
    const sdk = new Tearleads({
      blobStoreFactory: () => createMemoryBlobStore(),
      database: { execSql, id: "search-mini-app-real-sdk" },
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    });
    let view: ReturnType<typeof render> | null = null;

    try {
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

      sdk.session.setContext({
        containerId: "folder-root",
        organizationId: "org-1",
      });
      sdk.deviceFirst
        .open()
        .view.updateRuntime(sdk.containerContents.workflowRuntime());

      const runtimeInput = sdk.runtime.input();
      const loggedErrors: Array<{ error: unknown; message: string }> = [];
      const runtimeSnapshot = {
        ...runtimeInput,
        auth: {
          ...runtimeInput.auth,
          authToken: null,
          organizationId: "org-1",
        },
        infra: {
          ...runtimeInput.infra,
          dbId: "search-mini-app-real-sdk",
          dbStatus: "ready" as const,
        },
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
      );
      activeSpies.push(
        spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
          isBootstrapping: false,
        } as unknown as ReturnType<
          typeof SystemBootstrapProvider.useSystemBootstrap
        >),
      );
      activeSpies.push(
        spyOn(
          UserSystemContainersProvider,
          "useUserSystemContainers",
        ).mockReturnValue([]),
      );
      activeSpies.push(
        spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
      );
      activeSpies.push(
        spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
          runtimeSnapshot as unknown as ReturnType<
            typeof TearleadsProvider.useTearleadsRuntime
          >,
        ),
      );

      const happyDomWindow = window as typeof window & {
        happyDOM?: { setURL: (url: string) => void };
      };
      happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
      window.history.replaceState(null, "", "/app/search");
      const miniApps = createMiniApps(() => null);

      view = render(
        <WindowStateProvider>
          <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
            <MiniAppBusProvider>
              <Search />
            </MiniAppBusProvider>
          </AppNavigationProvider>
        </WindowStateProvider>,
      );

      const input = view.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "994411" } });

      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      // Clear the query first so stale rows from the trigram search cannot
      // satisfy the subsequent Current folder assertion before debounce settles.
      fireEvent.change(input, { target: { value: "" } });
      await waitFor(() => {
        expect(
          view?.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).toBeNull();
      });

      // Switch to Current folder scope and verify word matching works too.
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

  test("settles without infinite re-renders when a query has no matches in a tall viewport", async () => {
    const database = await createTestExecSql("search-mini-app-empty-loop");
    const execSql = database.execSql as ExecSql;
    const sdk = new Tearleads({
      blobStoreFactory: () => createMemoryBlobStore(),
      database: { execSql, id: "search-mini-app-empty-loop" },
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    });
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
      get: () => 700,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 900,
    });

    let view: ReturnType<typeof render> | null = null;
    try {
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

      sdk.session.setContext({
        containerId: "folder-root",
        organizationId: "org-1",
      });
      sdk.deviceFirst
        .open()
        .view.updateRuntime(sdk.containerContents.workflowRuntime());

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

      const runtimeInput = sdk.runtime.input();
      const runtimeSnapshot = {
        ...runtimeInput,
        auth: {
          ...runtimeInput.auth,
          authToken: null,
          organizationId: "org-1",
        },
        infra: {
          ...runtimeInput.infra,
          dbId: "search-mini-app-empty-loop",
          dbStatus: "ready" as const,
        },
      };

      activeSpies.push(
        spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
          clearWorker: () => undefined,
          status: "ready",
          waitingForAnotherTab: false,
        } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
      );
      activeSpies.push(
        spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
          isBootstrapping: false,
        } as unknown as ReturnType<
          typeof SystemBootstrapProvider.useSystemBootstrap
        >),
      );
      activeSpies.push(
        spyOn(
          UserSystemContainersProvider,
          "useUserSystemContainers",
        ).mockReturnValue([]),
      );
      activeSpies.push(
        spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk),
      );
      activeSpies.push(
        spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
          runtimeSnapshot as unknown as ReturnType<
            typeof TearleadsProvider.useTearleadsRuntime
          >,
        ),
      );

      const happyDomWindow = window as typeof window & {
        happyDOM?: { setURL: (url: string) => void };
      };
      happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
      window.history.replaceState(null, "", "/app/search");
      const miniApps = createMiniApps(() => null);

      view = render(
        <WindowStateProvider>
          <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
            <MiniAppBusProvider>
              <Search />
            </MiniAppBusProvider>
          </AppNavigationProvider>
        </WindowStateProvider>,
      );

      const input = view.getByRole("searchbox");
      fireEvent.change(input, { target: { value: "no-such-document-xyz" } });

      await waitFor(() => {
        expect(view?.getByText("No matching documents")).toBeTruthy();
      });

      const countAfterSettled = nonEmptySearchCalls.length;
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(view.getByText("No matching documents")).toBeTruthy();
      expect(nonEmptySearchCalls.length).toBe(countAfterSettled);
      expect(nonEmptySearchCalls.length).toBeLessThanOrEqual(2);

      // A follow-up query after the empty state keeps the measured tall-viewport
      // limit (29) immediately instead of dipping back to the unmeasured 24.
      nonEmptySearchCalls.length = 0;
      fireEvent.change(input, { target: { value: "another-missing-query" } });
      await waitFor(() => {
        expect(nonEmptySearchCalls.length).toBe(1);
        expect(view?.getByText("No matching documents")).toBeTruthy();
      });
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(nonEmptySearchCalls).toEqual([
        { limit: 29, query: "another-missing-query" },
      ]);
      expect(view.getByText("No matching documents")).toBeTruthy();
    } finally {
      view?.unmount();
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
      sdk.dispose();
      database.close();
    }
  });
});
