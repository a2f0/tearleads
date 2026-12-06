import type { PropsWithChildren } from "react";
import { SeedRunnerProvider } from "../providers/seed/SeedRunnerProvider";
import { useVerifiedPeerUserId } from "./useVerifiedPeerUserId";

/**
 * Dual-pane demo wrapper that feeds the verified opposite-pane peer user ID
 * into `SeedRunnerProvider`. Single-pane hosts (`app`, Electrobun, Capacitor)
 * mount `AppRuntimeProvider` outside any `PaneSideProvider` and render
 * `SeedRunnerProvider` directly instead.
 */
export function DemoSeedRunnerProvider({ children }: PropsWithChildren) {
  const verifiedPeerUserId = useVerifiedPeerUserId(true);
  return (
    <SeedRunnerProvider verifiedPeerUserId={verifiedPeerUserId}>
      {children}
    </SeedRunnerProvider>
  );
}
