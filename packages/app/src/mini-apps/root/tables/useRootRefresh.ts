import { useWindowRefreshMenuItem } from "@tearleads/windowing";

/** A view's Refresh in the window toolbar, busy for as long as it loads. */
export function useRootRefresh({
  loading,
  priority = 0,
  refresh,
}: {
  readonly loading: boolean;
  /** Above 0 takes the place of the Refresh of the view that this one is in. */
  readonly priority?: number;
  readonly refresh: () => void;
}): void {
  useWindowRefreshMenuItem({
    onRefresh: refresh,
    priority,
    refreshing: loading,
  });
}
