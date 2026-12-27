import { useCallback, useMemo } from "react";
import { AppErrorBoundary } from "./components/shared/AppErrorBoundary";
import type { AppHostConfig } from "./host/AppHostConfig";
import { combineBackgroundSyncDeviceResetClear } from "./host/BackgroundSyncController";
import { DeviceResetGate } from "./providers/device-reset/DeviceResetGate";
import { DiagnosticsProvider } from "./providers/logging/DiagnosticsProvider";
import { Layout } from "./shell/layout/Layout";

interface AppProps {
  hostConfig: AppHostConfig;
}

export function App({ hostConfig }: AppProps) {
  const { backgroundSyncController, clearNativeCache, telemetryConsent } =
    hostConfig;

  const clearDeviceCache = useMemo(
    () =>
      combineBackgroundSyncDeviceResetClear(
        backgroundSyncController,
        clearNativeCache,
      ),
    [backgroundSyncController, clearNativeCache],
  );

  const handleWiped = useCallback(() => {
    telemetryConsent.refresh();
    backgroundSyncController?.refresh();
  }, [backgroundSyncController, telemetryConsent]);

  return (
    <DiagnosticsProvider value={hostConfig.diagnostics}>
      <AppErrorBoundary area="app" diagnostics={hostConfig.diagnostics}>
        <DeviceResetGate
          clearNativeCache={clearDeviceCache}
          onWiped={handleWiped}
        >
          <Layout hostConfig={hostConfig} />
        </DeviceResetGate>
      </AppErrorBoundary>
    </DiagnosticsProvider>
  );
}
