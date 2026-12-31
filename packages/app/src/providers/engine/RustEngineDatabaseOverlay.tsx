import { type PropsWithChildren, useMemo } from "react";
import { DatabaseContext } from "../db/databaseContext";
import { useRustEngineDatabaseBridge } from "../db/rustEngineDatabaseBridge";
import { TearleadsRuntimeInfraOverlay } from "../sdk/TearleadsProvider";
import type { EngineHostContextValue } from "./engineProviderTypes";
import { getOrCreateEngineBlobStore } from "./thumbnails/engineThumbnails";

export function RustEngineDatabaseOverlay({
  children,
  engineHost,
}: PropsWithChildren<{ readonly engineHost: EngineHostContextValue }>) {
  const value = useRustEngineDatabaseBridge(engineHost);
  const blobStore = useMemo(
    () =>
      engineHost.client
        ? getOrCreateEngineBlobStore(engineHost.client)
        : undefined,
    [engineHost.client],
  );
  return (
    <DatabaseContext.Provider value={value}>
      <TearleadsRuntimeInfraOverlay
        blobStore={blobStore}
        dbId={value.id}
        dbStatus={value.status === "disabled" ? "idle" : value.status}
      >
        {children}
      </TearleadsRuntimeInfraOverlay>
    </DatabaseContext.Provider>
  );
}
