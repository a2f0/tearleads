import { afterEach, expect, test } from "bun:test";
import type { DomainScope } from "@tearleads/client-sdk";
import {
  createDomainScope,
  getOrCreateDomainSyncCoordinator,
  requestAllDomainSyncLanes,
  waitForDomainSyncCoordinatorToSettle,
} from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerSyncLanesPanel } from "./ExplorerSyncLanesPanel";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function ToolbarProbe() {
  const refresh = useWindowRefreshMenuItemValue();
  const actions = useWindowTitleBarActions();

  return (
    <div aria-label="Toolbar" role="toolbar">
      {refresh ? (
        <button
          aria-label={refresh.label}
          disabled={refresh.disabled}
          type="button"
          onClick={refresh.onClick}
        />
      ) : null}
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

function renderSyncLanesPanelElement(input: {
  domainScope: DomainScope;
  selectedLaneKey?: string | null;
}) {
  return (
    <WindowMenuProvider>
      <ExplorerSyncLanesPanel
        domainScope={input.domainScope}
        onOpenLaneDetail={() => undefined}
        selectedLaneKey={input.selectedLaneKey ?? null}
      />
      <ToolbarProbe />
    </WindowMenuProvider>
  );
}

function renderSyncLanesPanelContainer(input: {
  domainScope: DomainScope;
  selectedLaneKey?: string | null;
}) {
  return render(renderSyncLanesPanelElement(input));
}

test("ExplorerSyncLanesPanel triggers a manual sync from Refresh", async () => {
  const domainScope = createDomainScope();
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  let runCount = 0;
  coordinator.registerLane("lane-a", {
    run: async () => {
      runCount += 1;
    },
  });

  const view = renderSyncLanesPanelContainer({ domainScope });

  const button = await view.findByRole("button", {
    name: "Refresh",
  });
  fireEvent.click(button);

  expect(
    await waitForDomainSyncCoordinatorToSettle(domainScope, {
      quietMs: 0,
      timeoutMs: 1_000,
    }),
  ).toBe(true);
  expect(runCount).toBe(1);
});

test("ExplorerSyncLanesPanel keeps Refresh enabled while syncing", async () => {
  const domainScope = createDomainScope();
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  let releaseLane: () => void = () => undefined;
  coordinator.registerLane("lane-a", {
    run: () =>
      new Promise<void>((resolve) => {
        releaseLane = resolve;
      }),
  });
  // Kick off a sync that stays in flight so the snapshot reports pending work.
  requestAllDomainSyncLanes(domainScope);

  const view = renderSyncLanesPanelContainer({ domainScope });

  const button = (await view.findByRole("button", {
    name: "Refresh",
  })) as HTMLButtonElement;
  // The action stays ENABLED with work in flight: re-requesting is idempotent,
  // and a queue that looks stuck with pending work is exactly when the manual
  // escape hatch must remain usable (issue #1672).
  await waitFor(() => {
    expect(button.disabled).toBe(false);
  });

  releaseLane();
  await waitForDomainSyncCoordinatorToSettle(domainScope, {
    quietMs: 0,
    timeoutMs: 1_000,
  });
});

test("Clear completed hides completed lanes from list and metrics, keeps others, and reappears on rerun", async () => {
  const domainScope = createDomainScope();
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  let completeRuns = 0;
  const completeLane = coordinator.registerLane("documents:alpha", {
    label: "Alpha",
    run: async () => {
      completeRuns += 1;
    },
  });
  const failingLane = coordinator.registerLane("documents:beta", {
    label: "Beta",
    onUnexpectedError: () => undefined,
    run: async () => {
      throw new Error("still broken");
    },
  });

  const view = renderSyncLanesPanelContainer({ domainScope });
  const clearButton = (await view.findByRole("button", {
    name: EXPLORER_LABELS.syncLanesClearCompletedAction,
  })) as HTMLButtonElement;
  // Both lanes are idle before running, so there is nothing completed to clear.
  expect(clearButton.disabled).toBe(true);

  await act(async () => {
    completeLane.requestSync();
    failingLane.requestSync();
    await waitForDomainSyncCoordinatorToSettle(domainScope, {
      quietMs: 0,
      timeoutMs: 1_000,
    });
  });

  await waitFor(() => {
    expect(clearButton.disabled).toBe(false);
  });
  expect(view.getByRole("button", { name: /Registered/u }).textContent).toBe(
    "2Registered",
  );
  expect(view.getByRole("button", { name: /Complete/u }).textContent).toBe(
    "1Complete",
  );

  fireEvent.click(clearButton);

  await waitFor(() => {
    expect(clearButton.disabled).toBe(true);
  });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.getByRole("button", { name: /Registered/u }).textContent).toBe(
    "1Registered",
  );
  expect(view.getByRole("button", { name: /Complete/u }).textContent).toBe(
    "0Complete",
  );
  expect(view.getByRole("button", { name: /Errors/u }).textContent).toBe(
    "1Errors",
  );
  expect(
    view.container.querySelectorAll(".explorer-sync-lane-table-row"),
  ).toHaveLength(1);

  // Persists across unmount/remount within the same scope.
  view.unmount();
  const reopened = renderSyncLanesPanelContainer({ domainScope });
  expect(
    reopened.getByRole("button", { name: /Registered/u }).textContent,
  ).toBe("1Registered");
  expect(reopened.getByRole("button", { name: /Complete/u }).textContent).toBe(
    "0Complete",
  );

  // Refresh still re-drives the cleared pump lane, which immediately reappears.
  await act(async () => {
    fireEvent.click(reopened.getByRole("button", { name: "Refresh" }));
    await waitForDomainSyncCoordinatorToSettle(domainScope, {
      quietMs: 0,
      timeoutMs: 1_000,
    });
  });
  expect(completeRuns).toBe(2);
  await waitFor(() => {
    expect(
      reopened.getByRole("button", { name: /Complete/u }).textContent,
    ).toBe("1Complete");
  });
  expect(
    reopened.getByRole("button", { name: /Registered/u }).textContent,
  ).toBe("2Registered");

  // Hide the clear button on lane detail, while keeping a cleared lane's detail readable.
  fireEvent.click(
    reopened.getByRole("button", {
      name: EXPLORER_LABELS.syncLanesClearCompletedAction,
    }),
  );
  await waitFor(() => {
    expect(
      reopened.getByRole("button", { name: /Complete/u }).textContent,
    ).toBe("0Complete");
  });
  expect(
    reopened.getByRole("button", { name: /Registered/u }).textContent,
  ).toBe("1Registered");
  reopened.rerender(
    renderSyncLanesPanelElement({
      domainScope,
      selectedLaneKey: "documents:alpha",
    }),
  );
  expect(
    reopened.queryByRole("button", {
      name: EXPLORER_LABELS.syncLanesClearCompletedAction,
    }),
  ).toBeNull();
  expect(reopened.getByText("documents:alpha")).toBeTruthy();
  coordinator.dispose();
});
