import type { PropsWithChildren } from "react";
import type { ExplorerInfoNavigation } from "../../model/explorerInfoPlace";
import { ExplorerRoutingProvider } from "./ExplorerDocumentRowPlace";
import { ExplorerInfoNavigationProvider } from "./ExplorerInfoNavigation";
import type { ExplorerRouting } from "./useExplorerDocumentRows";

/** What the route says is open inside Get Info, or inside a document. */
export function ExplorerNavigationProviders({
  children,
  routeState,
}: PropsWithChildren<{
  routeState: {
    readonly infoNavigation: ExplorerInfoNavigation;
    readonly routing: ExplorerRouting;
  };
}>) {
  return (
    <ExplorerInfoNavigationProvider value={routeState.infoNavigation}>
      <ExplorerRoutingProvider value={routeState.routing}>
        {children}
      </ExplorerRoutingProvider>
    </ExplorerInfoNavigationProvider>
  );
}
