import type { PropsWithChildren } from "react";
import type { AppHostConfig } from "../../host/AppHostConfig";
import { LocalKeyringLockProvider } from "../local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../logging/LogProvider";
import { TearleadsProvider } from "../sdk/TearleadsProvider";
import { AppCapabilitiesProvider } from "./AppCapabilitiesProvider";
import { AppHostConfigProvider } from "./AppHostConfigProvider";

interface AppHostEnvironmentProviderProps extends PropsWithChildren {
  readonly hostConfig: AppHostConfig;
}

/**
 * Layer 1 of `AppRuntimeProvider`: binds static host configuration, platform
 * capabilities, local keyring lock, diagnostics logging, and the SDK instance.
 */
export function AppHostEnvironmentProvider({
  children,
  hostConfig,
}: AppHostEnvironmentProviderProps) {
  return (
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider diagnostics={hostConfig.diagnostics}>
            <TearleadsProvider>{children}</TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>
  );
}
