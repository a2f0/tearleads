import type {
  ContainerContentsStoreRuntime,
  DeviceFirstContainerContents,
  EngineSliceView,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useMemo,
} from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { useDeviceFirstBinding } from "./useDeviceFirstBinding";
import { useDeviceFirstEngineSlice } from "./useDeviceFirstEngineSlice";
import { useDocumentIndexMaintenance } from "./useDocumentIndexMaintenance";

interface DeviceFirstContextValue extends DeviceFirstContainerContents {
  readonly runtime: ContainerContentsStoreRuntime;
}

const DeviceFirstContext = createContext<DeviceFirstContextValue | null>(null);
const DeviceFirstRuntimeSliceContext = createContext<
  EngineSliceView<"runtime"> | null | undefined
>(undefined);

function DeviceFirstRuntimeSliceProvider({ children }: PropsWithChildren) {
  const runtimeSlice = useDeviceFirstEngineSlice();
  return (
    <DeviceFirstRuntimeSliceContext.Provider value={runtimeSlice}>
      {children}
    </DeviceFirstRuntimeSliceContext.Provider>
  );
}

export function DeviceFirstProvider({ children }: PropsWithChildren) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const runtime = useRuntimeScopedMemo(
    () => tearleads.containerContents.workflowRuntime(),
    [tearleads],
  );
  const deviceFirst = useDeviceFirstBinding({
    events: appData.state.events,
    logLabel: "Container contents",
    runtime,
  });
  useDocumentIndexMaintenance(deviceFirst.documentIndexes);
  const value = useMemo(
    () => ({ ...deviceFirst, runtime }),
    [deviceFirst, runtime],
  );

  return (
    <DeviceFirstContext.Provider value={value}>
      <DeviceFirstRuntimeSliceProvider>
        {children}
      </DeviceFirstRuntimeSliceProvider>
    </DeviceFirstContext.Provider>
  );
}

/**
 * Live SQLite-backed Rust `"runtime"` ViewModel slice provided by
 * `DeviceFirstProvider` on its own isolated context so runtime slice updates
 * never fan out to `useDeviceFirstContainerContents()` consumers. Falls back to
 * a direct `"runtime"` subscription when rendered outside `DeviceFirstProvider`.
 */
export function useDeviceFirstRuntimeSlice(): EngineSliceView<"runtime"> | null {
  const fromContext = useContext(DeviceFirstRuntimeSliceContext);
  const direct = useDeviceFirstEngineSlice({
    enabled: fromContext === undefined,
  });
  return fromContext !== undefined ? fromContext : direct;
}

export function useDeviceFirstContainerContents(): DeviceFirstContextValue {
  const context = useContext(DeviceFirstContext);
  if (!context) {
    throw new Error(
      "useDeviceFirstContainerContents must be used within a DeviceFirstProvider.",
    );
  }

  return context;
}
