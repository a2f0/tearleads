import { spyOn } from "bun:test";
import {
  type ContainerContentsStore,
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
} from "../../../src/providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../../src/providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../../src/providers/logging/LogProvider";
import { TearleadsProvider } from "../../../src/providers/sdk/TearleadsProvider";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";
import { createHostConfigForTest } from "../testHostConfig";

type EngineSliceName = keyof EngineSliceStateMap;
type EngineTransportCommand = Parameters<EngineTransport["execute"]>[0];
type SliceParamsMap = {
  readonly [K in EngineSliceName]: Extract<
    EngineTransportCommand,
    { readonly method: "getSliceSnapshot"; readonly slice: K }
  >["params"];
};
type TargetSliceCommand<TSlice extends EngineSliceName> = {
  readonly method: "getSliceSnapshot";
  readonly slice: TSlice;
  readonly params?: SliceParamsMap[TSlice];
};

function isTargetSliceCommand<TSlice extends EngineSliceName>(
  command: EngineTransportCommand,
  slice: TSlice,
): command is EngineTransportCommand & TargetSliceCommand<TSlice> {
  return command.method === "getSliceSnapshot" && command.slice === slice;
}

export function createSliceSnapshotTransport<TSlice extends EngineSliceName>(
  slice: TSlice,
  readSnapshot: (params: SliceParamsMap[TSlice]) => EngineSliceSnapshot,
): {
  readonly invalidate: (slices?: ReadonlyArray<EngineSliceName>) => void;
  readonly transport: EngineTransport;
} {
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (isTargetSliceCommand(command, slice)) {
        return {
          kind: "sliceSnapshot",
          snapshot: readSnapshot(command.params),
        };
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
  return {
    invalidate: (slices = [slice]) => {
      pushHandlers?.onInvalidateSlices?.([...slices]);
    },
    transport,
  };
}

export function createSliceHostConfig(
  transport: EngineTransport,
): AppHostConfig {
  return createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });
}

export function EngineSliceProviders({
  children,
  hostConfig,
}: PropsWithChildren<{ readonly hostConfig: AppHostConfig }>) {
  return (
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>{children}</EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>
  );
}

export function EngineHostOnlyProviders({
  children,
  hostConfig,
}: PropsWithChildren<{ readonly hostConfig: AppHostConfig }>) {
  return (
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>{children}</EngineProvider>
    </AppHostConfigProvider>
  );
}

export async function openMemoryEngineHost(
  host: EngineHostContextValue | null,
  dbName: string,
): Promise<void> {
  await act(async () => {
    await host?.open({
      dbName,
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });
}

export async function closeMemoryEngineHost(
  host: EngineHostContextValue | null,
): Promise<void> {
  await act(async () => {
    await host?.close();
  });
}

export function stubDeviceFirstContainerContents(
  getSnapshot: () => unknown,
  restorers: Array<() => void>,
): void {
  const unused = async () => undefined;
  const legacyContainerStore = {
    ensureSystemContainer: unused,
    getSnapshot,
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;
  const spy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyContainerStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {} as never,
    view: {} as never,
  });
  restorers.push(() => spy.mockRestore());
}
