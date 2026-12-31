import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import * as AppNavigationProvider from "../../navigation/AppNavigationProvider";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { SyncStatusPopoverContent } from "./SyncStatusPopoverContent";
import type { SyncStatusResult } from "./useSyncStatus";

const restores: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restores.splice(0)) restore();
});

const WAITING: SyncStatusResult = {
  unavailableReason: null,
  billingBlock: null,
  lanes: { failed: 0, firstError: null, running: 0 },
  pausedOrganizationCount: 0,
  pendingWriteCount: 2,
  queueReadFailed: false,
  status: "pending",
  title: "2 changes not yet synced",
};

const QUERIES = {
  listPendingDownloads: async () => [],
} as unknown as ContainerDocumentQueries;

function mountRuntime(input: {
  dbReady: boolean;
  isAuthenticated: boolean;
  online: boolean;
}) {
  const domainScope = createDomainScope();
  const syncNow = mock((_command: unknown) => undefined);
  const mockEngine = createMockEngineClient({
    dispatch: (command) => {
      if (command.method === "syncNow") {
        syncNow(command);
        return { kind: "ok" };
      }
      return undefined;
    },
  });
  const runtime = {
    auth: { isAuthenticated: input.isAuthenticated },
    infra: { dbStatus: input.dbReady ? "ready" : "opening" },
    state: { domainScope, online: input.online },
  } as unknown as RuntimeSnapshot;
  const openMiniApp = mock(() => {});
  const spies = [
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(runtime),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: { documentQueries: () => QUERIES },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
    spyOn(AppNavigationProvider, "useAppNavigationActions").mockReturnValue({
      openMiniApp,
    } as unknown as ReturnType<
      typeof AppNavigationProvider.useAppNavigationActions
    >),
  ];
  restores.push(() => {
    for (const spy of spies) spy.mockRestore();
  });
  const close = mock(() => {});
  const view = render(
    <SyncStatusPopoverContent close={close} sync={WAITING} />,
  );
  return { close, domainScope, openMiniApp, syncNow, view };
}

test("Sync now dispatches syncNow on the engine client, and links open their views", async () => {
  const { close, openMiniApp, syncNow, view } = mountRuntime({
    dbReady: true,
    isAuthenticated: true,
    online: true,
  });

  fireEvent.click(view.getByRole("button", { name: "Sync now" }));
  await waitFor(() => expect(syncNow).toHaveBeenCalledTimes(1));
  expect(syncNow).toHaveBeenCalledWith({
    method: "syncNow",
    resetBackoff: true,
  });
  expect(close).toHaveBeenCalledTimes(1);

  fireEvent.click(view.getByRole("button", { name: "Open Outgoing" }));
  expect(openMiniApp).toHaveBeenCalledWith({
    appId: "explorer",
    pathSegments: ["outgoing"],
  });
});

for (const [label, blocked] of [
  ["offline", { online: false }],
  ["signed out", { isAuthenticated: false }],
  ["with the database closed", { dbReady: false }],
] as const) {
  test(`Sync now is not offered ${label}`, () => {
    const { view } = mountRuntime({
      dbReady: true,
      isAuthenticated: true,
      online: true,
      ...blocked,
    });
    expect(view.queryByRole("button", { name: "Sync now" })).toBeNull();
    expect(view.getByRole("button", { name: "Open Outgoing" })).toBeTruthy();
  });
}
