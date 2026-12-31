import { afterEach, expect, spyOn, test } from "bun:test";
import { createDomainScope, type DomainScope } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import * as EngineThumbnails from "../../providers/engine/thumbnails/engineThumbnails";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import type * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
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

function setupEngineMock() {
  const listBlobInfoCalls: Array<unknown> = [];
  const mockEngine = createMockEngineClient();
  const clientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);
  const listSpy = spyOn(
    EngineThumbnails,
    "listEngineBlobInfo",
  ).mockImplementation(async (_client, query) => {
    listBlobInfoCalls.push(query);
    return { rows: [], totalCount: 0 };
  });
  restorers.push(
    () => clientSpy.mockRestore(),
    () => listSpy.mockRestore(),
  );
  return { listBlobInfoCalls, mockEngine };
}

test("useExplorerBlobInfoLoader ignores unrelated state.events and coalesces engine updates", async () => {
  const { listBlobInfoCalls, mockEngine } = setupEngineMock();
  const domainScope = createDomainScope();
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

  // Rapid engine slice notifications coalesce into a single refetch.
  act(() => {
    mockEngine.emitSlice("document-session");
    mockEngine.emitSlice("explorer");
    mockEngine.emitSlice("sync-queues");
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
