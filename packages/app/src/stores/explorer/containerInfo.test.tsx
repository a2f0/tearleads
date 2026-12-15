import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  createDomainScope,
  type EngineClient,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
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

test("useExplorerContainerInfoLoader keeps callback identity when auth/state objects rotate without mode changes", async () => {
  const dispatched: Array<{
    readonly method?: string;
    readonly [key: string]: unknown;
  }> = [];
  const engineClient = {
    dispatch: async (command: {
      readonly method?: string;
      readonly [key: string]: unknown;
    }) => {
      dispatched.push(command);
      if (command.method === "getContainer") {
        return {
          container: {
            id: "container-1",
            localCreatedAt: "2026-05-18T10:00:00.000Z",
            localUpdatedAt: "2026-05-18T11:00:00.000Z",
            metadataDocumentId: null,
            organizationId: "org-1",
            parentId: "root",
          },
          kind: "container",
        };
      }
      return { kind: "ok" };
    },
  } as unknown as EngineClient;
  const tearleads = {} as ReturnType<typeof TearleadsProvider.useTearleads>;
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(tearleads),
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engineClient,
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

  const firstInfo = await view.result.current("container-1");
  expect(firstInfo).toEqual({
    local: {
      createdAt: "2026-05-18T10:00:00.000Z",
      updatedAt: "2026-05-18T11:00:00.000Z",
    },
    remoteInfo: null,
  });
  expect(dispatched).toEqual([
    { containerId: "container-1", method: "getContainer" },
  ]);

  // Going offline updates the loader identity and stays local-only.
  view.rerender({ isAuthenticated: true, online: false });
  expect(view.result.current).not.toBe(initialLoader);
  const offlineInfo = await view.result.current("container-1");
  expect(offlineInfo.remoteInfo).toBeNull();
});
