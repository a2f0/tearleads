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

const ignoreGroups = () => {};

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

  const firstInfo = await view.result.current("container-1", ignoreGroups);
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
  const offlineInfo = await view.result.current("container-1", ignoreGroups);
  expect(offlineInfo.remoteInfo).toBeNull();
});

/**
 * Renders the loader over a synced container whose projection is missing and
 * whose organization read model never answers, as on a freshly paired device.
 * `methods` has every command the loader sent.
 */
function renderLoaderWhileReadModelSyncs() {
  const methods: Array<string | undefined> = [];
  const engineClient = {
    dispatch: async (command: { readonly method?: string }) => {
      methods.push(command.method);
      if (command.method === "getContainer") {
        return {
          container: {
            id: "container-1",
            metadataDocumentId: "metadata-1",
            organizationId: "org-1",
            parentId: "root",
          },
          kind: "container",
        };
      }
      if (command.method === "syncQueryContainerProjections") {
        return {
          kind: "syncStatus",
          status: {
            effects: [],
            lastWorkflowResult: {
              kind: "containerProjectionsQuery",
              ok: true,
              requestId: 1,
              results: [],
            },
          },
        };
      }
      return new Promise(() => {});
    },
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      {} as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engineClient,
    ),
  );
  const appData = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    },
    state: {
      containerId: "root",
      domainScope: createDomainScope(),
      online: true,
    },
  } as unknown as Pick<TearleadsProvider.RuntimeSnapshot, "auth" | "state">;
  const view = renderHook(() =>
    useExplorerContainerInfoLoader({ appData, nodes: [SAMPLE_NODE] }),
  );
  /** Loads the info and tells how the load ended, if it ended in a second. */
  const load = (onGroupsLoading: Parameters<typeof view.result.current>[1]) =>
    Promise.race([
      view.result.current("container-1", onGroupsLoading).then(
        () => "loaded",
        (error: unknown) => (error as Error).message,
      ),
      Bun.sleep(1_000).then(() => "still waiting"),
    ]);
  return { load, methods };
}

test("useExplorerContainerInfoLoader never waits for the organization's groups", async () => {
  const { load, methods } = renderLoaderWhileReadModelSyncs();
  // It answers, here with the missing projection, while the groups still load.
  const loadingGroups: Array<Promise<unknown>> = [];
  const answer = await load((groups) => {
    loadingGroups.push(groups);
  });
  expect(answer).toBe("Container info could not be loaded.");
  expect(loadingGroups).toHaveLength(1);
  expect(methods).toContain("getOrgReadModel");
});

test("useExplorerContainerInfoLoader loads no groups for a caller that has them", async () => {
  const { load, methods } = renderLoaderWhileReadModelSyncs();
  expect(await load(null)).toBe("Container info could not be loaded.");
  expect(methods).toEqual(["getContainer", "syncQueryContainerProjections"]);
});
