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
import { withEngineWorkflowInfraOverlay } from "../../providers/engine/overlayEngineWorkflowInfra";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../providers/sdk/useRuntimeScopedMemo";
import { updateEngineContainerStoreApiBaseUrl } from "../explorer/engineContainerContentsStore";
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
  engineClient: ReturnType<typeof useIdentityEngineClient>,
  enabled: boolean,
): ContainerContentsStoreRuntime | null {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const rawRuntime = useRuntimeScopedMemo(
    () => (enabled ? tearleads.containerContents.workflowRuntime() : null),
    [enabled, tearleads],
  );
  return useMemo<ContainerContentsStoreRuntime | null>(
    () =>
      rawRuntime && engineClient
        ? withEngineWorkflowInfraOverlay(rawRuntime, appData.infra)
        : rawRuntime,
    [appData.infra, engineClient, rawRuntime],
  );
}

export function DeviceFirstProvider({ children }: PropsWithChildren) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const runtime =
    useEngineOverlaidContainerRuntime(engineClient, true) ??
    tearleads.containerContents.workflowRuntime();
  const legacyDeviceFirst = useDeviceFirstBinding({
    enabled: engineClient === null,
    events: appData.state.events,
    logLabel: "Container contents",
    runtime,
  });
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const engineDeviceFirst = useMemo(
    () =>
      engineClient
        ? getOrCreateEngineDeviceFirst(engineClient, runtime, apiBaseUrl)
        : null,
    [apiBaseUrl, engineClient, runtime],
  );
  useLayoutEffect(() => {
    if (engineClient) {
      updateEngineContainerStoreApiBaseUrl(engineClient, apiBaseUrl);
    }
    engineDeviceFirst?.containerStore.updateRuntime(runtime);
    engineDeviceFirst?.view.updateRuntime(runtime);
  }, [apiBaseUrl, engineClient, engineDeviceFirst, runtime]);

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
 * Returns the mounted `DeviceFirstProvider` context value when present, or
 * `null` when rendered outside `DeviceFirstProvider` (without requiring
 * `TearleadsProvider` to be mounted).
 */
export function useDeviceFirstContextIfMounted(): DeviceFirstContextValue | null {
  return useContext(DeviceFirstContext);
}

/**
 * Resolves the active `DeviceFirstContainerContents` from `DeviceFirstProvider`
 * when mounted, or falls back to the Rust engine bundle (when an identity-bound
 * `EngineClient` is open) or `tearleads.deviceFirst.open()` in legacy tests
 * rendered without `DeviceFirstProvider`.
 */
export function useOptionalDeviceFirstContainerContents(): DeviceFirstContainerContents {
  const fromContext = useContext(DeviceFirstContext);
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const fallbackRuntime = useEngineOverlaidContainerRuntime(
    engineClient,
    !fromContext && engineClient !== null,
  );
  const fallbackEngineDeviceFirst = useMemo(
    () =>
      !fromContext && engineClient && fallbackRuntime
        ? getOrCreateEngineDeviceFirst(
            engineClient,
            fallbackRuntime,
            apiBaseUrl,
          )
        : null,
    [apiBaseUrl, engineClient, fallbackRuntime, fromContext],
  );
  useLayoutEffect(() => {
    if (!fallbackEngineDeviceFirst || !fallbackRuntime) return;
    if (engineClient) {
      updateEngineContainerStoreApiBaseUrl(engineClient, apiBaseUrl);
    }
    fallbackEngineDeviceFirst.containerStore.updateRuntime(fallbackRuntime);
    fallbackEngineDeviceFirst.view.updateRuntime(fallbackRuntime);
  }, [apiBaseUrl, engineClient, fallbackEngineDeviceFirst, fallbackRuntime]);
  const legacyFallback = useRuntimeScopedMemo(
    () => (!fromContext && !engineClient ? tearleads.deviceFirst.open() : null),
    [engineClient, fromContext, tearleads],
  );
  return (
    fromContext ??
    fallbackEngineDeviceFirst ??
    legacyFallback ??
    tearleads.deviceFirst.open()
  );
}
