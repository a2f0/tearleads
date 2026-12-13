import type {
  ContainerContentsStoreRuntime,
  DeviceFirstContainerContents,
  EngineSliceView,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useContext,
  useLayoutEffect,
  useMemo,
} from "react";
import { withEngineWorkflowInfraOverlay } from "../../providers/engine/overlayEngineWorkflowInfra";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useOptionalTearleads,
  useOptionalTearleadsRuntime,
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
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

function useEngineOverlaidContainerRuntime(
  tearleads: Tearleads | null,
  engineClient: ReturnType<typeof useIdentityEngineClient>,
  enabled: boolean,
): ContainerContentsStoreRuntime | null {
  const appData = useOptionalTearleadsRuntime();
  const rawRuntime = useMemo(() => {
    void appData;
    return enabled && tearleads
      ? tearleads.containerContents.workflowRuntime()
      : null;
  }, [appData, enabled, tearleads]);
  return useMemo<ContainerContentsStoreRuntime | null>(
    () =>
      rawRuntime && engineClient && appData
        ? withEngineWorkflowInfraOverlay(rawRuntime, appData.infra)
        : rawRuntime,
    [appData, engineClient, rawRuntime],
  );
}

export function DeviceFirstProvider({ children }: PropsWithChildren) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const runtime =
    useEngineOverlaidContainerRuntime(tearleads, engineClient, true) ??
    tearleads.containerContents.workflowRuntime();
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
    engineDeviceFirst?.containerStore.updateRuntime(runtime);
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
export function useOptionalDeviceFirstContainerContents(
  tearleadsOverride?: Tearleads,
): DeviceFirstContainerContents {
  const fromContext = useContext(DeviceFirstContext);
  const contextTearleads = useOptionalTearleads();
  const appData = useOptionalTearleadsRuntime();
  const tearleads = tearleadsOverride ?? contextTearleads;
  const engineClient = useIdentityEngineClient();
  const fallbackRuntime = useEngineOverlaidContainerRuntime(
    tearleads,
    engineClient,
    !fromContext && engineClient !== null,
  );
  const fallbackEngineDeviceFirst = useMemo(
    () =>
      !fromContext && engineClient && fallbackRuntime
        ? getOrCreateEngineDeviceFirst(engineClient, fallbackRuntime)
        : null,
    [engineClient, fallbackRuntime, fromContext],
  );
  useLayoutEffect(() => {
    if (!fallbackEngineDeviceFirst || !fallbackRuntime) return;
    fallbackEngineDeviceFirst.containerStore.updateRuntime(fallbackRuntime);
    fallbackEngineDeviceFirst.view.updateRuntime(fallbackRuntime);
  }, [fallbackEngineDeviceFirst, fallbackRuntime]);
  const legacyFallback = useMemo(() => {
    void appData;
    return !fromContext && !engineClient && tearleads
      ? tearleads.deviceFirst.open()
      : null;
  }, [appData, engineClient, fromContext, tearleads]);
  const resolved =
    fromContext ??
    fallbackEngineDeviceFirst ??
    legacyFallback ??
    tearleads?.deviceFirst.open() ??
    null;
  if (!resolved) {
    throw new Error(
      "useOptionalDeviceFirstContainerContents requires DeviceFirstProvider, TearleadsProvider, or an explicit Tearleads instance.",
    );
  }
  return resolved;
}
