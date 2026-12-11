import { afterEach, expect, test } from "bun:test";
import {
  useWindowRefreshMenuItem,
  useWindowRefreshMenuItemValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { act, cleanup, render } from "@testing-library/react";
import { EXPLORER_LABELS } from "../labels";
import { useExplorerRefreshMenuItems } from "./useExplorerRefreshMenuItems";

afterEach(cleanup);

interface ToolbarState {
  readonly actions: ReturnType<typeof useWindowTitleBarActions>;
  readonly refresh: ReturnType<typeof useWindowRefreshMenuItemValue>;
}

/**
 * Reads what both shells draw: the routed app bar and the windowed toolbar
 * show the title-bar actions and the winning refresh registration.
 */
function ToolbarProbe({ read }: { read: (state: ToolbarState) => void }) {
  read({
    actions: useWindowTitleBarActions(),
    refresh: useWindowRefreshMenuItemValue(),
  });
  return null;
}

/** The Sync Lanes panel's own Refresh, which carries no run state. */
function SyncLanesRefresh() {
  useWindowRefreshMenuItem({ onRefresh: () => undefined, priority: 200 });
  return null;
}

function ExplorerItems(props: {
  readonly onCancel: () => void;
  readonly onRebuild: () => Promise<boolean>;
  readonly refreshing: boolean;
  readonly showRebuild: boolean;
}) {
  useExplorerRefreshMenuItems({
    onCancel: props.onCancel,
    onRebuild: props.onRebuild,
    onRefresh: async () => true,
    ready: true,
    refreshing: props.refreshing,
    showRebuild: props.showRebuild,
  });
  return null;
}

function renderSyncLanes(refreshing: boolean, showRebuild: boolean) {
  let state: ToolbarState | null = null;
  const rebuilds: string[] = [];
  const cancels: string[] = [];
  const element = (next: { refreshing: boolean; showRebuild: boolean }) => (
    <WindowMenuProvider>
      <SyncLanesRefresh />
      <ExplorerItems
        onCancel={() => cancels.push("cancel")}
        onRebuild={async () => {
          rebuilds.push("rebuild");
          return true;
        }}
        refreshing={next.refreshing}
        showRebuild={next.showRebuild}
      />
      <ToolbarProbe
        read={(next) => {
          state = next;
        }}
      />
    </WindowMenuProvider>
  );
  const view = render(element({ refreshing, showRebuild }));
  return {
    cancels,
    rebuilds,
    rerender: (next: { refreshing: boolean; showRebuild: boolean }) =>
      view.rerender(element(next)),
    state: (): ToolbarState => {
      if (!state) throw new Error("The toolbar probe never rendered.");
      return state;
    },
  };
}

function rebuildAction(state: ToolbarState) {
  return state.actions.find(
    (action) => action.label === EXPLORER_LABELS.syncLanesRebuildAction,
  );
}

test("Rebuild is a toolbar action, offered only while Sync Lanes is shown", async () => {
  const view = renderSyncLanes(false, false);
  expect(rebuildAction(view.state())).toBeUndefined();

  view.rerender({ refreshing: false, showRebuild: true });
  const action = rebuildAction(view.state());
  expect(action?.disabled).toBe(false);
  await act(async () => {
    await action?.onClick();
  });
  expect(view.rebuilds).toEqual(["rebuild"]);

  // A running refresh disables it, as it disables Refresh.
  view.rerender({ refreshing: true, showRebuild: true });
  expect(rebuildAction(view.state())?.disabled).toBe(true);
});

test("a running Explorer refresh outranks the Sync Lanes panel's Refresh", () => {
  const view = renderSyncLanes(false, true);
  // Idle, the panel's own Refresh wins, as before.
  expect(view.state().refresh?.refreshing).toBe(false);
  expect(view.state().refresh?.onCancel).toBe(null);

  // Running, Explorer's wins, so the run shows its progress and Cancel.
  view.rerender({ refreshing: true, showRebuild: true });
  const refresh = view.state().refresh;
  expect(refresh?.refreshing).toBe(true);
  act(() => {
    refresh?.onCancel?.();
  });
  expect(view.cancels).toEqual(["cancel"]);
});
