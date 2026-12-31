import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createDomainScope, type DomainScope } from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../../../test/helpers/engine/mockEngineClient";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import * as UseIdentityEngineClient from "../../../../providers/engine/useIdentityEngineClient";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerSyncLanesPanel } from "./ExplorerSyncLanesPanel";

let engineSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  engineSpy?.mockRestore();
  engineSpy = null;
});

afterEach(() => {
  cleanup();
  engineSpy?.mockRestore();
  engineSpy = null;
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
  return renderInfoPage(renderSyncLanesPanelElement(input));
}

test("ExplorerSyncLanesPanel triggers a manual sync from Refresh", async () => {
  const domainScope = createDomainScope();
  let runCount = 0;
  const mockEngine = createMockEngineClient({
    dispatch: (command) => {
      if (command.method === "syncNow") {
        runCount += 1;
        return { kind: "ok" };
      }
      return undefined;
    },
  });
  engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);

  const view = renderSyncLanesPanelContainer({ domainScope });

  const button = await view.findByRole("button", {
    name: "Refresh",
  });
  fireEvent.click(button);

  await waitFor(() => {
    expect(runCount).toBe(1);
  });
});

test("ExplorerSyncLanesPanel keeps Refresh enabled while syncing", async () => {
  const domainScope = createDomainScope();
  const mockEngine = createMockEngineClient({
    initialSyncStatus: {
      rootRefreshInProgress: true,
    },
  });
  engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);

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
});

test("Clear completed hides completed lanes from list and metrics, keeps others, and reappears on rerun", async () => {
  const domainScope = createDomainScope();
  let refreshCount = 0;
  const mockEngine = createMockEngineClient({
    dispatch: (command) => {
      if (command.method === "syncNow") {
        refreshCount += 1;
        mockEngine.emitSyncStatus({
          pendingDocumentSyncs: [{ documentId: "doc-beta", localId: "beta" }],
          rootListingConfirmed: true,
          rootListingConfirmedAt: `2026-12-15T00:0${refreshCount}:00.000Z`,
          rootRefreshInProgress: true,
          treeReady: true,
        });
        mockEngine.emitSyncStatus({
          pendingDocumentSyncs: [{ documentId: "doc-beta", localId: "beta" }],
          rootListingConfirmed: true,
          rootListingConfirmedAt: `2026-12-15T00:0${refreshCount}:00.000Z`,
          rootRefreshInProgress: false,
          treeReady: true,
        });
        return { kind: "ok" };
      }
      return undefined;
    },
    initialSyncStatus: {
      pendingDocumentSyncs: [{ documentId: "doc-beta", localId: "beta" }],
      treeReady: false,
    },
  });
  engineSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);

  const view = renderSyncLanesPanelContainer({ domainScope });
  const clearButton = (await view.findByRole("button", {
    name: EXPLORER_LABELS.syncLanesClearCompletedAction,
  })) as HTMLButtonElement;
  expect(clearButton.disabled).toBe(true);

  await act(async () => {
    mockEngine.emitSyncStatus({
      pendingDocumentSyncs: [{ documentId: "doc-beta", localId: "beta" }],
      rootListingConfirmed: true,
      rootListingConfirmedAt: "2026-12-15T00:00:00.000Z",
      treeReady: true,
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
  expect(
    view.container.querySelectorAll(".explorer-sync-lane-table-row"),
  ).toHaveLength(1);

  // Persists across unmount/remount within the same scope.
  view.unmount();
  const reopened = renderSyncLanesPanelContainer({ domainScope });
  await waitFor(() => {
    expect(
      reopened.getByRole("button", { name: /Registered/u }).textContent,
    ).toBe("1Registered");
  });
  expect(reopened.getByRole("button", { name: /Complete/u }).textContent).toBe(
    "0Complete",
  );

  // Refresh still re-drives the cleared lane, which immediately reappears.
  await act(async () => {
    fireEvent.click(reopened.getByRole("button", { name: "Refresh" }));
  });
  expect(refreshCount).toBe(1);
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
  reopened.rerender(
    renderSyncLanesPanelElement({
      domainScope,
      selectedLaneKey: "engine:containers",
    }),
  );
  expect(
    reopened.queryByRole("button", {
      name: EXPLORER_LABELS.syncLanesClearCompletedAction,
    }),
  ).toBeNull();
  expect(reopened.getByText("engine:containers")).toBeTruthy();
});
