import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerInfo,
  type ContainerNode,
  createDomainScope,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useExplorerContainerInfoLoader } from "./containerInfo";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

const SAMPLE_NODE: ContainerNode = {
  id: "container-1",
  kind: "container",
  name: "Documents",
  organizationId: "org-1",
  parentId: "root",
  syncState: syncedContainerDocumentObjectSyncState,
};

const EMPTY_INFO: ContainerInfo = {
  local: {
    createdAt: "2026-05-18T10:00:00.000Z",
    updatedAt: "2026-05-18T11:00:00.000Z",
  },
  remoteInfo: null,
};

test("useExplorerContainerInfoLoader keeps callback identity when auth/state objects rotate without mode changes", async () => {
  const calls: Array<{
    containerId: string;
    parentId: string | null;
    remoteInfoMode: string;
  }> = [];
  const tearleads = {
    containerContents: {
      loadContainerInfo: async (input: {
        containerId: string;
        parentId: string | null;
        remoteInfoMode: string;
      }) => {
        calls.push(input);
        return EMPTY_INFO;
      },
    },
  };
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
  );

  const nodes = [SAMPLE_NODE];
  const domainScope = createDomainScope();
  const makeAppData = (isAuthenticated: boolean, online: boolean) =>
    ({
      auth: {
        authToken: "token",
        isAuthenticated,
        organizationId: "org-1",
        userId: "user-1",
      },
      state: { containerId: "root", domainScope, online },
    }) as unknown as Pick<TearleadsProvider.RuntimeSnapshot, "auth" | "state">;

  const view = renderHook(
    ({
      isAuthenticated,
      online,
    }: {
      isAuthenticated: boolean;
      online: boolean;
    }) =>
      useExplorerContainerInfoLoader({
        appData: makeAppData(isAuthenticated, online),
        nodes,
      }),
    { initialProps: { isAuthenticated: true, online: true } },
  );

  const initialLoader = view.result.current;
  // Re-rendering with fresh auth/state objects and identical booleans must keep the same callback.
  view.rerender({ isAuthenticated: true, online: true });
  expect(view.result.current).toBe(initialLoader);

  await view.result.current("container-1");
  expect(calls).toEqual([
    {
      containerId: "container-1",
      parentId: "root",
      remoteInfoMode: "if-synced",
    },
  ]);

  // Going offline updates the loader and switches remoteInfoMode to "never".
  view.rerender({ isAuthenticated: true, online: false });
  expect(view.result.current).not.toBe(initialLoader);
  await view.result.current("container-1");
  expect(calls[1]).toEqual({
    containerId: "container-1",
    parentId: "root",
    remoteInfoMode: "never",
  });
});
