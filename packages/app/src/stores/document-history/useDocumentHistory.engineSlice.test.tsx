import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import * as Runtime from "../../providers/sdk/TearleadsProvider";
import {
  type DocumentHistoryControls,
  useDocumentHistory,
} from "./useDocumentHistory";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useDocumentHistory consumes live Rust document-history slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let updates: EngineSliceStateMap["document-history"]["updates"] = [
    {
      createdAt: "2026-01-01T00:00:00Z",
      id: "upd-1",
      origin: "local",
      rekeyCount: 0,
      status: "synced",
      updateId: "srv-1",
    },
  ];
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedLocalIds: Array<string | undefined> = [];

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "document-history"
      ) {
        requestedLocalIds.push(command.params?.localId);
        const snapshot: EngineSliceSnapshot<"document-history"> = {
          revision,
          slice: "document-history",
          state: {
            attributionSpans: [],
            localId: command.params?.localId ?? null,
            updates,
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue({
    documents: {
      openHistory: async () => null,
      subscribe: () => () => undefined,
    },
  } as unknown as Tearleads);
  const runtimeSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { dbStatus: "idle", execSql: {} },
    state: { domainScope: {} },
  } as unknown as Runtime.RuntimeSnapshot);
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );

  const captured: {
    controls: DocumentHistoryControls | null;
    host: EngineHostContextValue | null;
  } = {
    controls: null,
    host: null,
  };

  function Probe({ localId }: { readonly localId: string }) {
    captured.host = useOptionalEngineHost();
    captured.controls = useDocumentHistory(localId);
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe localId="doc-history-1" />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  expect(captured.controls?.engineSlice).toBeNull();

  await act(async () => {
    await captured.host?.open({
      dbName: "doc-history-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.controls?.engineSlice?.status).toBe("ready");
    expect(
      captured.controls?.engineSlice?.state?.updates.map((u) => u.id),
    ).toEqual(["upd-1"]);
  });
  expect(requestedLocalIds.at(-1)).toBe("doc-history-1");

  // Push invalidation refreshes document-history slice reactively.
  revision = 2;
  updates = [
    ...updates,
    {
      createdAt: "2026-01-02T00:00:00Z",
      id: "upd-2",
      origin: "remote",
      rekeyCount: 0,
      status: "synced",
      updateId: "srv-2",
    },
  ];
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["document-history"]);
  });

  await waitFor(() => {
    expect(captured.controls?.engineSlice?.revision).toBe(2);
    expect(
      captured.controls?.engineSlice?.state?.updates.map((u) => u.id),
    ).toEqual(["upd-1", "upd-2"]);
  });

  // Closing the Rust engine clears engineSlice seamlessly.
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.controls?.engineSlice).toBeNull();

  view.unmount();
});
