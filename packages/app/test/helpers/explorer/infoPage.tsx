import { type RenderResult, render } from "@testing-library/react";
import {
  type PropsWithChildren,
  type ReactElement,
  useMemo,
  useState,
} from "react";
import { ExplorerInfoNavigationProvider } from "../../../src/mini-apps/explorer/detail/row-detail/ExplorerInfoNavigation";
import {
  type ExplorerInfoNavigation,
  type ExplorerInfoPlace,
  FIRST_EXPLORER_INFO_PLACE,
} from "../../../src/mini-apps/explorer/model/explorerInfoPlace";

/** Stands in for Explorer's route: keeps where a page of tabs is open. */
export function LocalInfoPage({
  children,
  initialPlace = FIRST_EXPLORER_INFO_PLACE,
  onMove,
}: PropsWithChildren<{
  initialPlace?: ExplorerInfoPlace | undefined;
  onMove?: ((place: ExplorerInfoPlace) => void) | undefined;
}>) {
  const [place, setPlace] = useState(initialPlace);
  const navigation = useMemo<ExplorerInfoNavigation>(() => {
    const move = (nextPlace: ExplorerInfoPlace) => {
      setPlace(nextPlace);
      onMove?.(nextPlace);
    };
    return {
      closeInfoRow: () => move({ rowKey: null, tab: place.tab }),
      openInfoRow: (rowKey) => move({ rowKey, tab: place.tab }),
      place,
      selectInfoTab: (tab) => move({ rowKey: null, tab }),
    };
  }, [onMove, place]);
  return (
    <ExplorerInfoNavigationProvider value={navigation}>
      {children}
    </ExplorerInfoNavigationProvider>
  );
}

/** Renders a page of tabs, or a part of one, open where a link names. */
export function renderInfoPage(
  page: ReactElement,
  initialPlace?: ExplorerInfoPlace,
  onMove?: (place: ExplorerInfoPlace) => void,
): RenderResult {
  return render(page, {
    wrapper: ({ children }: PropsWithChildren) => (
      <LocalInfoPage initialPlace={initialPlace} onMove={onMove}>
        {children}
      </LocalInfoPage>
    ),
  });
}
