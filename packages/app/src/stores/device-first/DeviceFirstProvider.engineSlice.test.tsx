import { afterEach, expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createAppHostConfig } from "../../host/AppHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import {
  DeviceFirstProvider,
  useDeviceFirstContainerContents,
} from "./DeviceFirstProvider";

afterEach(cleanup);

test("DeviceFirstProvider consumes live Rust runtime slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let treeReady = false;
  let pausedOrganizationCount = 0;
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "runtime"
      ) {
        const snapshot: EngineSliceSnapshot<"runtime"> = {
          revision,
          slice: "runtime",
          state: {
            authenticated: true,
            lifecycle: "active",
            pausedOrganizationCount,
            realtimeState: "acknowledged",
            schemaVersion: 25,
            syncInitialized: true,
            tableCount: 74,
            treeReady,
            version: "0.1.0",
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

  const captured: {
    deviceFirst: ReturnType<typeof useDeviceFirstContainerContents> | null;
    host: EngineHostContextValue | null;
  } = {
    deviceFirst: null,
    host: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.deviceFirst = useDeviceFirstContainerContents();
    return null;
  }

  const hostConfig = createAppHostConfig({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <DeviceFirstProvider>
                  <Probe />
                </DeviceFirstProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode: engine closed, engineSlice is null, legacy binding works.
  expect(captured.deviceFirst?.engineSlice).toBeNull();
  expect(captured.deviceFirst?.containerStore).toBeDefined();

  await act(async () => {
    await captured.host?.open({
      dbName: "device-first-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  await waitFor(() => {
    expect(captured.deviceFirst?.engineSlice?.status).toBe("ready");
  });
  expect(captured.deviceFirst?.engineSlice?.revision).toBe(1);
  expect(captured.deviceFirst?.engineSlice?.state?.treeReady).toBe(false);
  expect(
    captured.deviceFirst?.engineSlice?.state?.pausedOrganizationCount,
  ).toBe(0);

  // Push invalidation refreshes the runtime slice snapshot reactively.
  revision = 2;
  treeReady = true;
  pausedOrganizationCount = 2;
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["runtime"]);
  });

  await waitFor(() => {
    expect(captured.deviceFirst?.engineSlice?.revision).toBe(2);
    expect(captured.deviceFirst?.engineSlice?.state?.treeReady).toBe(true);
    expect(
      captured.deviceFirst?.engineSlice?.state?.pausedOrganizationCount,
    ).toBe(2);
  });

  // Closing the Rust engine clears engineSlice seamlessly.
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.deviceFirst?.engineSlice).toBeNull();
  expect(captured.deviceFirst?.containerStore).toBeDefined();

  view.unmount();
});
