import invariant from "invariant";
import { createContext, useContext } from "react";
import type { MiniAppTabDescriptor } from "../../../../components/mini-app/MiniAppLayout";
import type {
  ExplorerInfoNavigation,
  ExplorerInfoTab,
} from "../../model/explorerInfoPlace";

const ExplorerInfoNavigationContext =
  createContext<ExplorerInfoNavigation | null>(null);

export const ExplorerInfoNavigationProvider =
  ExplorerInfoNavigationContext.Provider;

export function useExplorerInfoNavigation(): ExplorerInfoNavigation {
  const navigation = useContext(ExplorerInfoNavigationContext);
  invariant(navigation, "Expected Explorer's info navigation.");
  return navigation;
}

/**
 * The page's open tab, or its first when it does not show the one named, and
 * how to open another.
 */
export function useExplorerInfoTab<Tab extends ExplorerInfoTab>(
  tabs: ReadonlyArray<MiniAppTabDescriptor<Tab>>,
  firstTab: Tab,
): readonly [Tab, (tab: Tab) => void] {
  const { place, selectInfoTab } = useExplorerInfoNavigation();
  const openTab = tabs.find(({ id }) => id === place.tab);
  return [openTab?.id ?? firstTab, selectInfoTab];
}
