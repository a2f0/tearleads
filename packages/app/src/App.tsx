import { AppErrorBoundary } from "./components/shared/AppErrorBoundary";
import type { AppHostConfig } from "./host/AppHostConfig";
import { DeviceResetGate } from "./providers/device-reset/DeviceResetGate";
import { DiagnosticsProvider } from "./providers/logging/DiagnosticsProvider";
import { Layout } from "./shell/layout/Layout";

interface AppProps {
  hostConfig: AppHostConfig;
}

export function App({ hostConfig }: AppProps) {
  return (
    <DiagnosticsProvider value={hostConfig.diagnostics}>
      <AppErrorBoundary area="app" diagnostics={hostConfig.diagnostics}>
        <DeviceResetGate
          clearNativeCache={hostConfig.clearNativeCache}
          onWiped={() => {
            hostConfig.telemetryConsent.refresh();
            hostConfig.backgroundSyncController?.refresh();
          }}
        >
          <Layout hostConfig={hostConfig} />
        </DeviceResetGate>
      </AppErrorBoundary>
    </DiagnosticsProvider>
  );
}
