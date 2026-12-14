import type { PropsWithChildren } from "react";
import { useMemo } from "react";
import type { AppHostConfig } from "../../../host/AppHostConfig";
import { AppRuntimeProvider } from "../../../providers/AppRuntimeProvider";
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import type { AppEngineRuntimeMode } from "../../../providers/engine/AppRuntimeLifecycleProvider";
import {
  usePaneSide,
  usePublishIdentityLink,
  useRegisterUserId,
} from "../dual-pane";

interface PaneProviderProps extends PropsWithChildren {
  hostConfig: AppHostConfig;
  /** Forwarded to the runtime's identity autopilot; see AppRuntimeProvider. */
  autoProvisionEnabled?: boolean | undefined;
  /** Forwarded to AppRuntimeProvider; defaults to `"rust-engine"`. */
  engineRuntimeMode?: AppEngineRuntimeMode | undefined;
}

// Publishes this pane's user ID and verified identity link into DualPaneProvider
// from the runtime layer so switching between windowed and routed layouts (or
// hiding a peer on narrow screens) never clears or re-verifies the peer link.
function PanePeerIdentityBridge() {
  const { userId } = useCryptoSession();
  useRegisterUserId(userId);
  usePublishIdentityLink();
  return null;
}

export function PaneProvider({
  autoProvisionEnabled,
  children,
  engineRuntimeMode,
  hostConfig,
}: PaneProviderProps) {
  const side = usePaneSide();
  const { disableLocalIdentityPersistence, localIdentityNamespace } =
    hostConfig;
  const paneLocalIdentityNamespace = disableLocalIdentityPersistence
    ? undefined
    : `${localIdentityNamespace ?? "tearleads.pane"}.${side}`;
  const paneHostConfig = useMemo(
    () =>
      hostConfig.withOverrides({
        localIdentityNamespace: paneLocalIdentityNamespace,
      }),
    [hostConfig, paneLocalIdentityNamespace],
  );

  return (
    <AppRuntimeProvider
      autoProvisionEnabled={autoProvisionEnabled}
      engineRuntimeMode={engineRuntimeMode}
      hostConfig={paneHostConfig}
    >
      <PanePeerIdentityBridge />
      {children}
    </AppRuntimeProvider>
  );
}
