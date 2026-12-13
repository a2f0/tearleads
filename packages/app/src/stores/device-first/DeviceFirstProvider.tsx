import type {
  ContainerContentsStoreRuntime,
  DeviceFirstContainerContents,
  EngineSliceView,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useLayoutEffect,
  useMemo,
} from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { getOrCreateEngineDeviceFirst } from "./engineDeviceFirst";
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
  const engineClient = useIdentityEngineClient();
  const rawRuntime = useRuntimeScopedMemo(
    () => tearleads.containerContents.workflowRuntime(),
    [tearleads],
  );
  const runtime = useMemo<ContainerContentsStoreRuntime>(
    () =>
      engineClient && rawRuntime.infra.dbStatus !== appData.infra.dbStatus
        ? {
            ...rawRuntime,
            infra: {
              ...rawRuntime.infra,
              dbStatus: appData.infra.dbStatus,
              execSql: appData.infra.execSql,
            },
          }
        : rawRuntime,
    [appData.infra.dbStatus, appData.infra.execSql, engineClient, rawRuntime],
  );
  const legacyDeviceFirst = useDeviceFirstBinding({
    enabled: engineClient === null,
    events: appData.state.events,
    logLabel: "Container contents",
    runtime,
  });
  const engineDeviceFirst = useMemo(
    () =>
      engineClient ? getOrCreateEngineDeviceFirst(engineClient, runtime) : null,
    [engineClient, runtime],
  );
  useLayoutEffect(() => {
    engineDeviceFirst?.view.updateRuntime(runtime);
  }, [engineDeviceFirst, runtime]);

  const activeDeviceFirst = engineDeviceFirst ?? legacyDeviceFirst;
  useDocumentIndexMaintenance(activeDeviceFirst.documentIndexes);
  const value = useMemo(
    () => ({ ...activeDeviceFirst, runtime }),
    [activeDeviceFirst, runtime],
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

/**
 * Resolves the active `DeviceFirstContainerContents` from `DeviceFirstProvider`
 * when mounted, or falls back to the Rust engine bundle (when an identity-bound
 * `EngineClient` is open) or `tearleads.deviceFirst.open()` in legacy tests
 * rendered without `DeviceFirstProvider`.
 */
export function useOptionalDeviceFirstContainerContents(): DeviceFirstContainerContents {
  const fromContext = useContext(DeviceFirstContext);
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const scopeKey = appData.state.domainScope;
  return useMemo(() => {
    if (fromContext) return fromContext;
    if (engineClient) {
      return getOrCreateEngineDeviceFirst(
        engineClient,
        tearleads.containerContents.workflowRuntime(),
      );
    }
    void scopeKey;
    return tearleads.deviceFirst.open();
  }, [engineClient, fromContext, scopeKey, tearleads]);
}
