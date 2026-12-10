import type { PropsWithChildren } from "react";
import { DemoPeerBootstrap } from "../demo/DemoPeerBootstrap";
import { DemoSeedRunnerProvider } from "../demo/DemoSeedRunnerProvider";
import type { AppHostConfig } from "../host/AppHostConfig";
import { IdentityAutopilot } from "../identity/IdentityAutopilot";
import { DeviceFirstProvider } from "../stores/device-first/DeviceFirstProvider";
import { FavoritesProvider } from "../stores/favorites/FavoritesProvider";
import { BillingProvider } from "./billing/BillingProvider";
import { CryptoSessionProvider } from "./crypto/CryptoSessionProvider";
import { DatabaseProvider } from "./db/DatabaseProvider";
import { DirectCheckoutProvider } from "./direct-checkout/DirectCheckoutProvider";
import { EngineProvider } from "./engine/EngineProvider";
import { FileSaverProvider } from "./file-saver/FileSaverProvider";
import { FileViewerProvider } from "./file-viewer/FileViewerProvider";
import { AppHostConfigProvider } from "./host/AppHostConfigProvider";
import { IdentityProvider } from "./identity/IdentityProvider";
import { IdentityLinkResolverProvider } from "./identity-links/IdentityLinkResolverProvider";
import { LocalKeyringLockProvider } from "./local-keyring/LocalKeyringLockProvider";
import { DiagnosticsIdentityReset } from "./logging/DiagnosticsIdentityReset";
import { LogProvider } from "./logging/LogProvider";
import { PurchasesProvider } from "./purchases/PurchasesProvider";
import { TearleadsProvider } from "./sdk/TearleadsProvider";
import { SeedRunnerProvider } from "./seed/SeedRunnerProvider";
import { SyncModeProvider } from "./sync-mode/SyncModeProvider";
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
}

export function AppRuntimeProvider({
  autoProvisionEnabled = true,
  children,
  hostConfig,
}: AppRuntimeProviderProps) {
  return (
    <AppHostConfigProvider value={hostConfig}>
      <FileSaverProvider>
        <FileViewerProvider>
          <PurchasesProvider>
            <DirectCheckoutProvider>
              <LocalKeyringLockProvider>
                <LogProvider diagnostics={hostConfig.diagnostics}>
                  <SyncModeProvider>
                    <TearleadsProvider>
                      <DatabaseProvider>
                        <EngineProvider>
                          <IdentityProvider>
                            <DiagnosticsIdentityReset />
                            <CryptoSessionProvider>
                              <UserSystemContainersProvider>
                                <DeviceFirstProvider>
                                  <FavoritesProvider>
                                    <SystemBootstrapProvider
                                      enabled={autoProvisionEnabled}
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
                                          <IdentityLinkResolverProvider>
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
                                          </IdentityLinkResolverProvider>
                                        </BillingProvider>
                                      </IdentityAutopilot>
                                    </SystemBootstrapProvider>
                                  </FavoritesProvider>
                                </DeviceFirstProvider>
                              </UserSystemContainersProvider>
                            </CryptoSessionProvider>
                          </IdentityProvider>
                        </EngineProvider>
                      </DatabaseProvider>
                    </TearleadsProvider>
                  </SyncModeProvider>
                </LogProvider>
              </LocalKeyringLockProvider>
            </DirectCheckoutProvider>
          </PurchasesProvider>
        </FileViewerProvider>
      </FileSaverProvider>
    </AppHostConfigProvider>
  );
}
