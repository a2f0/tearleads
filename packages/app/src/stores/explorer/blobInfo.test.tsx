import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainScope,
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useExplorerBlobInfoLoader } from "./blobInfo";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

function createRuntimeInput(
  domainScope: DomainScope,
  events: TearleadsProvider.RuntimeSnapshot["state"]["events"] = [],
): Pick<TearleadsProvider.RuntimeSnapshot, "infra" | "state"> {
  return {
    infra: {
      blobStore: {} as TearleadsProvider.RuntimeSnapshot["infra"]["blobStore"],
      dbId: "db-1",
      dbStatus: "ready" as const,
      documentProjectors:
        {} as TearleadsProvider.RuntimeSnapshot["infra"]["documentProjectors"],
      execSql: (async () => ({
        rows: [],
      })) as unknown as TearleadsProvider.RuntimeSnapshot["infra"]["execSql"],
    },
    state: {
      containerId: null,
      domainScope,
      events,
      online: true,
      peerScope: null,
      serverEventsConnected: true,
      serverEventsConnectionGeneration: 1,
      serverEventsPendingConnectAttempt: 0,
    },
  };
}

function setupSdkMock() {
  const listeners = new Set<() => void>();
  const listBlobInfoCalls: Array<unknown> = [];
  const sdk = {
    containerContents: {
      listBlobInfo: async (query?: unknown) => {
        listBlobInfoCalls.push(query);
        return { rows: [], totalCount: 0 };
      },
    },
    documents: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  } as unknown as Tearleads;
  const spy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(sdk);
  restorers.push(() => spy.mockRestore());
  return { listBlobInfoCalls, listeners };
}

test("useExplorerBlobInfoLoader ignores unrelated state.events and coalesces document updates", async () => {
  const { listBlobInfoCalls, listeners } = setupSdkMock();
  const domainScope = createDomainScope();
  restorers.push(() => getOrCreateDomainSyncCoordinator(domainScope).dispose());
  const baseAppData = createRuntimeInput(domainScope, []);

  // Mount a consumer effect like useBlobInfoList so we verify actual refetches.
  const view = renderHook(
    ({
      appData,
    }: {
      appData: Pick<TearleadsProvider.RuntimeSnapshot, "infra" | "state">;
    }) => {
      const loadBlobInfo = useExplorerBlobInfoLoader({
        appData,
        debounceMs: 10,
      });
      useEffect(() => {
        void loadBlobInfo({ limit: 10 });
      }, [loadBlobInfo]);
      return loadBlobInfo;
    },
    { initialProps: { appData: baseAppData } },
  );

  const initialLoader = view.result.current;
  expect(listBlobInfoCalls).toHaveLength(1);

  // Rotating appData.state because of incoming WebSocket events or online flaps
  // must not rotate the loader.
  view.rerender({
    appData: {
      infra: baseAppData.infra,
      state: {
        ...baseAppData.state,
        events: [
          {
            containerIds: [],
            declarationId: "decl-1",
            type: "known_containers_ack",
          },
        ] as TearleadsProvider.RuntimeSnapshot["state"]["events"],
        online: false,
      },
    },
  });
  expect(view.result.current).toBe(initialLoader);
  expect(listBlobInfoCalls).toHaveLength(1);

  // Rapid persisted document notifications coalesce into a single refetch.
  act(() => {
    for (const listener of listeners) {
      listener();
      listener();
      listener();
    }
  });
  expect(view.result.current).toBe(initialLoader);

  await waitFor(() => expect(listBlobInfoCalls).toHaveLength(2));
  const refreshedLoader = view.result.current;
  expect(refreshedLoader).not.toBe(initialLoader);

  // Confirm no second rotation fires after the coalesced timer settles.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  expect(view.result.current).toBe(refreshedLoader);
  expect(listBlobInfoCalls).toHaveLength(2);
});

test("useExplorerBlobInfoLoader ignores upload progress ticks and refreshes once sync settles", async () => {
  const { listBlobInfoCalls } = setupSdkMock();
  const domainScope = createDomainScope();
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  restorers.push(() => coordinator.dispose());
  const appData = createRuntimeInput(domainScope, []);

  const view = renderHook(() => {
    const loadBlobInfo = useExplorerBlobInfoLoader({ appData, debounceMs: 10 });
    useEffect(() => {
      void loadBlobInfo({ limit: 5 });
    }, [loadBlobInfo]);
    return loadBlobInfo;
  });

  const initialLoader = view.result.current;
  expect(listBlobInfoCalls).toHaveLength(1);

  // Upload progress notifications while work is pending must not trigger reloads.
  const uploadLane = coordinator.beginUploadLane("upload:blob-1", {
    blobStorageKey: "storage-1",
    label: "photo.png",
  });
  uploadLane.reportProgress({
    bytesTotal: 100,
    bytesUploaded: 50,
    partsCompleted: 1,
    partsTotal: 2,
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  expect(view.result.current).toBe(initialLoader);
  expect(listBlobInfoCalls).toHaveLength(1);

  // Completing the upload transitions pending work to idle and triggers one refresh.
  act(() => {
    uploadLane.complete();
  });
  await waitFor(() => expect(listBlobInfoCalls).toHaveLength(2));
  expect(view.result.current).not.toBe(initialLoader);
});
