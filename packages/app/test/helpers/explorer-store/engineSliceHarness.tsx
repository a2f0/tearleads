import { spyOn } from "bun:test";
import type {
  ContainerContentsStore,
  EngineClientCommand,
  EngineClientCommandResult,
  EngineSliceSnapshot,
  EngineSliceStateMap,
  EngineTransport,
  EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../../src/providers/engine/EngineProvider";
import * as UserSystemContainers from "../../../src/providers/system-bootstrap/UserSystemContainersProvider";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";
import {
  ExplorerProvider,
  useExplorer,
} from "../../../src/stores/explorer/ExplorerProvider";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  EngineSliceProviders,
  openMemoryEngineHost,
} from "../engine/engineSliceTestHarness";
import type { RestoreList } from "../undoAfterEach";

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

export function renderExplorerEngineHost(options: {
  children: ReactNode;
  transport: EngineTransport;
}) {
  const captured: { host: EngineHostContextValue | null } = { host: null };

  function HostProbe() {
    captured.host = useOptionalEngineHost();
    return null;
  }

  const hostConfig = createSliceHostConfig(options.transport);

  const view = render(
    <EngineSliceProviders hostConfig={hostConfig}>
      <HostProbe />
      {options.children}
    </EngineSliceProviders>,
  );

  return {
    capturedHost: captured,
    closeEngine: () => closeMemoryEngineHost(captured.host),
    openEngine: (dbName: string) => openMemoryEngineHost(captured.host, dbName),
    unmount: () => {
      view.unmount();
    },
  };
}

export function renderExplorerEngineSliceHarness(options: {
  containerId: string;
  legacyStore: ContainerContentsStore;
  logError?: () => void;
  restorers: RestoreList;
  systemContainers?: ReturnType<
    typeof UserSystemContainers.useUserSystemContainers
  >;
  transport: EngineTransport;
  userId?: string;
}) {
  const auth = {
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    organizationId: "org-1",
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
  ).mockReturnValue(options.systemContainers ?? []);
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

  const host = renderExplorerEngineHost({
    children: (
      <ExplorerProvider>
        <Probe />
      </ExplorerProvider>
    ),
    transport: options.transport,
  });

  return {
    captured,
    closeEngine: host.closeEngine,
    openEngine: host.openEngine,
    unmount: host.unmount,
  };
}
