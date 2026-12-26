import { spyOn } from "bun:test";
import {
  type ContainerContentsStore,
  createEngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, render } from "@testing-library/react";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../../src/providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../../src/providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../../src/providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../../src/providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../../src/providers/logging/LogProvider";
import { TearleadsProvider } from "../../../src/providers/sdk/TearleadsProvider";
import * as UserSystemContainers from "../../../src/providers/system-bootstrap/UserSystemContainersProvider";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";
import {
  ExplorerProvider,
  useExplorer,
} from "../../../src/stores/explorer/ExplorerProvider";
import { createHostConfigForTest } from "../testHostConfig";

function createExplorerSliceSnapshotResult(
  revision: number,
  containers: EngineSliceStateMap["explorer"]["containers"],
): {
  kind: "sliceSnapshot";
  snapshot: EngineSliceSnapshot<"explorer">;
} {
  return {
    kind: "sliceSnapshot",
    snapshot: {
      revision,
      slice: "explorer",
      state: {
        containers,
        documents: [],
        searchContainerIds: [],
        searchDocumentIds: [],
      },
    },
  };
}

export function createExplorerSliceTransport(options: {
  getSnapshot: (organizationId: string | undefined) => {
    containers: EngineSliceStateMap["explorer"]["containers"];
    revision: number;
  };
  onCommand?: (
    command: EngineClientCommand,
  ) =>
    | Promise<EngineClientCommandResult | null>
    | EngineClientCommandResult
    | null;
  onPushHandlers?: (handlers: EngineTransportPushHandlers | null) => void;
}): EngineTransport {
  return {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "explorer"
      ) {
        const { containers, revision } = options.getSnapshot(
          command.params?.organizationId,
        );
        return createExplorerSliceSnapshotResult(revision, containers);
      }
      const handled = await options.onCommand?.(command);
      return handled ?? { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      options.onPushHandlers?.(handlers);
      return () => {
        options.onPushHandlers?.(null);
      };
    },
  };
}

export function renderExplorerEngineSliceHarness(options: {
  containerId: string;
  legacyStore: ContainerContentsStore;
  logError?: () => void;
  organizationId?: string;
  restorers: Array<() => void>;
  systemContainers?: ReadonlyArray<unknown>;
  transport: EngineTransport;
  userId?: string;
}) {
  const organizationId = options.organizationId ?? "org-1";
  const auth = {
    defaultOrganizationId: organizationId,
    isAuthenticated: true,
    organizationId,
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
  };
  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: options.legacyStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {
      auth,
      state: {
        containerId: options.containerId,
        documentContainerId: options.containerId,
      },
      ...(options.logError !== undefined
        ? { util: { logError: options.logError } }
        : {}),
    } as never,
    view: {} as never,
  });
  const sysContainersSpy = spyOn(
    UserSystemContainers,
    "useUserSystemContainers",
  ).mockReturnValue((options.systemContainers ?? []) as never);
  options.restorers.push(
    () => deviceFirstSpy.mockRestore(),
    () => sysContainersSpy.mockRestore(),
  );

  const captured: {
    explorer: ReturnType<typeof useExplorer> | null;
    host: EngineHostContextValue | null;
  } = {
    explorer: null,
    host: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.explorer = useExplorer();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(options.transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <ExplorerProvider>
                  <Probe />
                </ExplorerProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  return {
    captured,
    closeEngine: async () => {
      await act(async () => {
        await captured.host?.close();
      });
    },
    openEngine: async (dbName: string) => {
      await act(async () => {
        await captured.host?.open({
          dbName,
          key: "k",
          persistence: "memory",
          scopeKey: "alice",
        });
      });
    },
    unmount: () => {
      view.unmount();
    },
  };
}
