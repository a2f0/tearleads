import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type DomainScope,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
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

test("useExplorerBlobInfoLoader ignores unrelated state.events rotations and coalesces document updates", async () => {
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

  const domainScope = createDomainScope();
  const baseAppData = createRuntimeInput(domainScope, []);
  const view = renderHook(
    ({
      appData,
    }: {
      appData: Pick<TearleadsProvider.RuntimeSnapshot, "infra" | "state">;
    }) => useExplorerBlobInfoLoader({ appData }),
    { initialProps: { appData: baseAppData } },
  );

  const initialLoader = view.result.current;

  // Rotating appData.state because of incoming WebSocket events must not rotate the loader.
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
      },
    },
  });
  expect(view.result.current).toBe(initialLoader);

  // Rapid persisted document notifications coalesce into one loader rotation.
  let rotations = 0;
  let lastLoader = initialLoader;
  act(() => {
    for (const listener of listeners) {
      listener();
      listener();
      listener();
    }
  });
  await waitFor(() => {
    if (view.result.current !== lastLoader) {
      rotations += 1;
      lastLoader = view.result.current;
    }
    expect(rotations).toBe(1);
  });

  await view.result.current({ limit: 1 });
  expect(listBlobInfoCalls).toEqual([{ limit: 1 }]);
});
