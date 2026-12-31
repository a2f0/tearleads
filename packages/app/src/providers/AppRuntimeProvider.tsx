import type { PropsWithChildren } from "react";
import type { AppHostConfig } from "../host/AppHostConfig";
import { EngineProvider } from "./engine/EngineProvider";
import { AppRuntimeSessionProvider } from "./engine/runtime/AppRuntimeSessionProvider";
import { AppHostEnvironmentProvider } from "./host/AppHostEnvironmentProvider";

interface AppRuntimeProviderProps extends PropsWithChildren {
  hostConfig: AppHostConfig;
  /**
   * Whether this runtime's identity autopilot may auto-provision. Defaults to
   * true; the workspace layer passes the workspace's active state so concurrently
   * mounted but inactive workspaces do not provision a second identity.
   */
  autoProvisionEnabled?: boolean | undefined;
}

/**
 * Composes the three collapsed runtime layers:
 * 1. {@link AppHostEnvironmentProvider} — host config, capabilities, keyring, logs, SDK
 * 2. {@link EngineProvider} — Rust engine host, `DatabaseContext`, and runtime infra overlay
 * 3. {@link AppRuntimeSessionProvider} — identity, session, engine lifecycle, stores, autopilot
 */
export function AppRuntimeProvider({
  autoProvisionEnabled = true,
  children,
  hostConfig,
}: AppRuntimeProviderProps) {
  return (
    <AppHostEnvironmentProvider hostConfig={hostConfig}>
      <EngineProvider>
        <AppRuntimeSessionProvider autoProvisionEnabled={autoProvisionEnabled}>
          {children}
        </AppRuntimeSessionProvider>
      </EngineProvider>
    </AppHostEnvironmentProvider>
  );
}
