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
  /**
   * Live SQLite-backed Rust `"runtime"` ViewModel slice when `EngineProvider`
   * has an open `EngineClient`, or `null` when running in legacy mode.
   */
  readonly engineSlice: EngineSliceView<"runtime"> | null;
  readonly runtime: ContainerContentsStoreRuntime;
}

const DeviceFirstContext = createContext<DeviceFirstContextValue | null>(null);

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
  const engineSlice = useDeviceFirstEngineSlice();
  useDocumentIndexMaintenance(deviceFirst.documentIndexes);
  const value = useMemo(
    () => ({ ...deviceFirst, engineSlice, runtime }),
    [deviceFirst, engineSlice, runtime],
  );

  return (
    <DeviceFirstContext.Provider value={value}>
      {children}
    </DeviceFirstContext.Provider>
  );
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
