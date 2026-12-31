import type { PropsWithChildren } from "react";
import { DemoPeerBootstrap } from "../../../demo/DemoPeerBootstrap";
import { DemoSeedRunnerProvider } from "../../../demo/DemoSeedRunnerProvider";
import { IdentityAutopilot } from "../../../identity/IdentityAutopilot";
import { DeviceFirstProvider } from "../../../stores/device-first/DeviceFirstProvider";
import { FavoritesProvider } from "../../../stores/favorites/FavoritesProvider";
import { SecurityIncidentsProvider } from "../../../stores/security-incidents/SecurityIncidentsProvider";
import { BillingProvider } from "../../billing/BillingProvider";
import { CryptoSessionProvider } from "../../crypto/CryptoSessionProvider";
import { useAppHostConfig } from "../../host/AppHostConfigProvider";
import { BackgroundAudioSessionReset } from "../../host/BackgroundAudioSessionReset";
import { IdentityProvider } from "../../identity/IdentityProvider";
import { DiagnosticsIdentityReset } from "../../logging/DiagnosticsIdentityReset";
import { SeedRunnerProvider } from "../../seed/SeedRunnerProvider";
import { SystemBootstrapProvider } from "../../system-bootstrap/SystemBootstrapProvider";
import { UserSystemContainersProvider } from "../../system-bootstrap/UserSystemContainersProvider";
import { AppRuntimeLifecycleProvider } from "./AppRuntimeLifecycleProvider";

interface AppRuntimeSessionProviderProps extends PropsWithChildren {
  readonly autoProvisionEnabled: boolean;
}

/**
 * Layer 3 of `AppRuntimeProvider`: mounts the identity/session state, thin
 * Rust-engine store facades, lifecycle coordinator, autopilot, billing, and
 * demo/seed runners above an active {@link EngineProvider}.
 */
export function AppRuntimeSessionProvider({
  autoProvisionEnabled,
  children,
}: AppRuntimeSessionProviderProps) {
  const hostConfig = useAppHostConfig();
  return (
    <IdentityProvider>
      <DiagnosticsIdentityReset />
      <BackgroundAudioSessionReset />
      <CryptoSessionProvider>
        <UserSystemContainersProvider>
          <DeviceFirstProvider>
            <FavoritesProvider>
              <SecurityIncidentsProvider>
                <SystemBootstrapProvider enabled={autoProvisionEnabled}>
                  <AppRuntimeLifecycleProvider>
                    <IdentityAutopilot enabled={autoProvisionEnabled}>
                      {hostConfig.profile.features.seedPeerIdentities && (
                        <DemoPeerBootstrap enabled={autoProvisionEnabled} />
                      )}
                      <BillingProvider>
                        {hostConfig.profile.features.panePeerUserIds ? (
                          <DemoSeedRunnerProvider>
                            {children}
                          </DemoSeedRunnerProvider>
                        ) : (
                          <SeedRunnerProvider>{children}</SeedRunnerProvider>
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
  );
}
