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
      if (command.method === "listContainerAttribution") {
        return {
          kind: "containerAttribution",
          result: {
            accessEvents: [
              {
                detailJson: "{}",
                epoch: 1,
                eventHash: "cev-1",
                eventId: "ceid-1",
                eventType: "container.create",
                manifestHash: "cmh-1",
                objectId: "container-1",
                objectKind: "container",
                organizationId: "org-1",
                previousManifestHash: null,
                signedAt: "2026-05-18T10:00:00.000Z",
                signerDeviceId: "dev-1",
                signerDeviceLabel: "MacBook",
                signerKeyFingerprint: "fp-1",
                signerUserId: "user-1",
                transparencyLeafIndex: null,
                transparencyLogId: null,
                transparencyTreeSize: null,
              },
            ],
            containerId: "container-1",
            metadataContributors: [],
            metadataSpans: [],
          },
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
    attribution: {
      accessEvents: [
        expect.objectContaining({
          eventType: "container.create",
          signerDeviceLabel: "MacBook",
          signerUserId: "user-1",
        }),
      ],
      metadataContributors: [],
      metadataSpans: [],
    },
    local: {
      createdAt: "2026-05-18T10:00:00.000Z",
      updatedAt: "2026-05-18T11:00:00.000Z",
    },
    remoteInfo: null,
  });
  expect(dispatched).toEqual([
    { containerId: "container-1", method: "getContainer" },
    {
      method: "listContainerAttribution",
      params: { containerId: "container-1" },
    },
  ]);

  // Going offline updates the loader identity and keeps local attribution loaded.
  view.rerender({ isAuthenticated: true, online: false });
  expect(view.result.current).not.toBe(initialLoader);
  const offlineInfo = await view.result.current("container-1", ignoreGroups);
  expect(offlineInfo.remoteInfo).toBeNull();
  expect(offlineInfo.attribution?.accessEvents).toHaveLength(1);
});

const FAILED = { error: "[sync_error] refused", ok: false } as const;

/**
 * Renders the loader over a synced container, for which the engine answers the
 * read of its access with `answer`. The organization read model never answers, as
 * on a freshly paired device. `methods` has every command the loader sent.
 */
function renderLoaderWhileReadModelSyncs(
  answer: Readonly<Record<string, unknown>> = FAILED,
) {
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
      if (command.method === "listContainerAttribution") {
        return {
          kind: "containerAttribution",
          result: {
            accessEvents: [],
            containerId: "container-1",
            metadataContributors: [],
            metadataSpans: [],
          },
        };
      }
      if (command.method === "remoteContainerMutation") {
        return {
          kind: "syncStatus",
          status: {
            effects: [],
            lastWorkflowResult: {
              kind: "remoteContainerMutation",
              operation: "readFolderAccess",
              requestId: 1,
              ...answer,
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
        (info) => info.remoteInfo,
        (error: unknown) => (error as Error).message,
      ),
      Bun.sleep(1_000).then(() => "still waiting"),
    ]);
  return { load, methods };
}

test("useExplorerContainerInfoLoader never waits for the organization's groups", async () => {
  const { load, methods } = renderLoaderWhileReadModelSyncs();
  // It answers, here with the refused folder, while the groups still load.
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
  expect(methods).toEqual([
    "getContainer",
    "listContainerAttribution",
    "remoteContainerMutation",
  ]);
});

function level(containerId: string, parentContainerId: string | null) {
  return {
    containerId,
    containerKeyEpoch: 3,
    containerKeyEpochId: `${containerId}-epoch`,
    directGrantCount: 1,
    eventHash: `${containerId}-event`,
    keyEpochHash: `${containerId}-key-epoch`,
    keyTargetHash: `${containerId}-key-target`,
    manifestHash: `${containerId}-manifest`,
    manifestHistoryCount: 2,
    parentContainerId,
    parentContainerKeyEpochId: parentContainerId && "root-epoch",
    parentManifestHash: parentContainerId && "root-manifest",
    recipientTargetCount: 4,
    referencedPrincipalCount: 5,
    wrapCount: 6,
  };
}

test("useExplorerContainerInfoLoader shows who has access as the engine has checked it", async () => {
  // By name the engine's order is not the locale's: capitals come first.
  const grants = [
    {
      accessLevel: "admin",
      inherited: true,
      sourceContainerId: "root",
      subjectId: "Zoe",
      subjectType: "user",
    },
    {
      accessLevel: "read",
      inherited: false,
      sourceContainerId: "container-1",
      subjectId: "adam",
      subjectType: "user",
    },
  ];
  const levels = [level("root", null), level("container-1", "root")];
  const { load } = renderLoaderWhileReadModelSyncs({
    data: { grants, levels, status: "read" },
    ok: true,
  });
  expect(await load(null)).toEqual({
    grantRows: grants,
    grants: [{ accessLevel: "read", subjectId: "adam", subjectType: "user" }],
    groups: [],
    security: {
      currentContainerKeyEpoch: 3,
      currentContainerKeyEpochId: "container-1-epoch",
      currentManifestHash: "container-1-manifest",
      currentManifestHistoryCount: 2,
      currentParentContainerKeyEpochId: "root-epoch",
      currentReferencedPrincipalCount: 5,
      path: levels,
      pathLength: 2,
    },
    syncCursors: expect.any(Array),
  } as unknown as Awaited<ReturnType<typeof load>>);
});

test("useExplorerContainerInfoLoader never shows a folder that it did not get as one without access", async () => {
  const unavailable = { data: { status: "unavailable" }, ok: true };
  expect(await renderLoaderWhileReadModelSyncs(unavailable).load(null)).toBe(
    "This folder no longer exists, or you no longer have access to it.",
  );
  const noFolder = { data: { grants: [], levels: [], status: "read" } };
  expect(
    await renderLoaderWhileReadModelSyncs({ ...noFolder, ok: true }).load(null),
  ).toBe("The folder's own state is missing.");
});

test("useExplorerContainerInfoLoader flags attributionUnavailable when listContainerAttribution fails", async () => {
  const engineClient = {
    dispatch: async (command: { readonly method?: string }) => {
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
      if (command.method === "listContainerAttribution") {
        throw new Error("sqlite read failed");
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
  const view = renderHook(() =>
    useExplorerContainerInfoLoader({
      appData: {
        auth: {
          authToken: "token",
          isAuthenticated: true,
          organizationId: "org-1",
          userId: "user-1",
        },
        state: {
          containerId: "root",
          domainScope: createDomainScope(),
          online: false,
        },
      } as unknown as Pick<TearleadsProvider.RuntimeSnapshot, "auth" | "state">,
      nodes: [SAMPLE_NODE],
    }),
  );
  const info = await view.result.current("container-1", ignoreGroups);
  expect(info.attribution).toBeNull();
  expect(info.attributionUnavailable).toBe(true);
});
