import type { PropsWithChildren } from "react";
import { DemoPeerBootstrap } from "../demo/DemoPeerBootstrap";
import { DemoSeedRunnerProvider } from "../demo/DemoSeedRunnerProvider";
import type { AppHostConfig } from "../host/AppHostConfig";
import { IdentityAutopilot } from "../identity/IdentityAutopilot";
import { DeviceFirstProvider } from "../stores/device-first/DeviceFirstProvider";
import { FavoritesProvider } from "../stores/favorites/FavoritesProvider";
import { SecurityIncidentsProvider } from "../stores/security-incidents/SecurityIncidentsProvider";
import { BillingProvider } from "./billing/BillingProvider";
import { CryptoSessionProvider } from "./crypto/CryptoSessionProvider";
import { DatabaseProvider } from "./db/DatabaseProvider";
import {
  type AppEngineRuntimeMode,
  AppRuntimeLifecycleProvider,
} from "./engine/AppRuntimeLifecycleProvider";
import { EngineProvider } from "./engine/EngineProvider";
import { AppCapabilitiesProvider } from "./host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "./host/AppHostConfigProvider";
import { IdentityProvider } from "./identity/IdentityProvider";
import { LocalKeyringLockProvider } from "./local-keyring/LocalKeyringLockProvider";
import { DiagnosticsIdentityReset } from "./logging/DiagnosticsIdentityReset";
import { LogProvider } from "./logging/LogProvider";
import { TearleadsProvider } from "./sdk/TearleadsProvider";
import { SeedRunnerProvider } from "./seed/SeedRunnerProvider";
import { SystemBootstrapProvider } from "./system-bootstrap/SystemBootstrapProvider";
import { UserSystemContainersProvider } from "./system-bootstrap/UserSystemContainersProvider";

interface AppRuntimeProviderProps extends PropsWithChildren {
  hostConfig: AppHostConfig;
  /**
   * Whether this runtime's identity autopilot may auto-provision. Defaults to
   * true; the workspace layer passes the workspace's active state so concurrently
   * mounted but inactive workspaces do not provision a second identity.
   */
  autoProvisionEnabled?: boolean | undefined;
  /**
   * Runtime engine mode. Defaults to `"rust-engine"` (co-located Rust engine
   * via `/engine-worker.js` or native `libtearleads_native`), keeping legacy
   * `DatabaseProvider` disabled so the app never double-opens the same OPFS
   * database file in both `worker.js` and `/engine-worker.js`.
   */
  engineRuntimeMode?: AppEngineRuntimeMode | undefined;
}

export function AppRuntimeProvider({
  autoProvisionEnabled = true,
  children,
  engineRuntimeMode = "rust-engine",
  hostConfig,
}: AppRuntimeProviderProps) {
  return (
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider diagnostics={hostConfig.diagnostics}>
            <TearleadsProvider
              disableServerEvents={engineRuntimeMode === "rust-engine"}
            >
              <EngineProvider>
                <DatabaseProvider
                  disabled={engineRuntimeMode === "rust-engine"}
                >
                  <IdentityProvider>
                    <DiagnosticsIdentityReset />
                    <CryptoSessionProvider>
                      <UserSystemContainersProvider>
                        <DeviceFirstProvider>
                          <FavoritesProvider>
                            <SecurityIncidentsProvider>
                              <SystemBootstrapProvider
                                enabled={autoProvisionEnabled}
                              >
                                <AppRuntimeLifecycleProvider
                                  engineRuntimeMode={engineRuntimeMode}
                                >
                                  <IdentityAutopilot
                                    enabled={autoProvisionEnabled}
                                  >
                                    {hostConfig.profile.features
                                      .seedPeerIdentities && (
                                      <DemoPeerBootstrap
                                        enabled={autoProvisionEnabled}
                                      />
                                    )}
                                    <BillingProvider>
                                      {hostConfig.profile.features
                                        .panePeerUserIds ? (
                                        <DemoSeedRunnerProvider>
                                          {children}
                                        </DemoSeedRunnerProvider>
                                      ) : (
                                        <SeedRunnerProvider>
                                          {children}
                                        </SeedRunnerProvider>
                                      )}
                                    </BillingProvider>
                                  </IdentityAutopilot>
                                </AppRuntimeLifecycleProvider>
                              </SystemBootstrapProvider>
                            </SecurityIncidentsProvider>
                          </FavoritesProvider>
                        </DeviceFirstProvider>
                      </UserSystemContainersProvider>
                    </CryptoSessionProvider>
                  </IdentityProvider>
                </DatabaseProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>
  );
}
