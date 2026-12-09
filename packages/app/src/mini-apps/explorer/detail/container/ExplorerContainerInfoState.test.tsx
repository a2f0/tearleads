import { afterEach, expect, test } from "bun:test";
import type { ContainerInfo } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useExplorerContainerInfo } from "./ExplorerContainerInfoState";
import {
  type ExplorerContainerInfoGrant,
  getContainerInfoShareableGroups,
  INITIAL_CONTAINER_INFO_RELOAD_STATE,
  isBlockingContainerInfoReload,
  transitionContainerInfoReload,
  upsertContainerInfoGrant,
} from "./explorerContainerInfoStateHelpers";

function createDeferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });

  return { promise, reject, resolve };
}

function createGroup(input: {
  current: boolean;
  groupId: string;
  name: string;
}) {
  return {
    createdAt: "2026-05-18T00:00:00.000Z",
    currentState: input.current
      ? {
          keyEpoch: 1,
          keyFingerprint: `${input.groupId}-key-fingerprint`,
          memberCount: 1,
          stateHash: `${input.groupId}-state`,
          version: 1,
        }
      : null,
    groupId: input.groupId,
    isBuiltin: input.name === "Admins",
    name: input.name,
    nameUnreadable: false,
    organizationId: "org-1",
  };
}

function createContainerInfo(
  overrides: Partial<ContainerInfo> = {},
): ContainerInfo {
  return {
    local: {
      createdAt: "2026-05-18T10:00:00.000Z",
      updatedAt: "2026-05-18T11:00:00.000Z",
    },
    remoteInfo: {
      grantRows: [
        {
          accessLevel: "read",
          inherited: false,
          sourceContainerId: "container-1",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      grants: [
        {
          accessLevel: "read",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      groups: [
        createGroup({ current: false, groupId: "stale-group", name: "Stale" }),
        createGroup({ current: true, groupId: "group-1", name: "Admins" }),
        createGroup({ current: true, groupId: "group-2", name: "Writers" }),
      ],
      syncCursors: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

test("upsertContainerInfoGrant appends and updates remote grants", () => {
  const info = createContainerInfo();
  const updatedGrant: ExplorerContainerInfoGrant = {
    accessLevel: "admin",
    subjectId: "group-1",
    subjectType: "group",
  };
  const appendedGrant: ExplorerContainerInfoGrant = {
    accessLevel: "write",
    subjectId: "user-1",
    subjectType: "user",
  };

  const updatedInfo = upsertContainerInfoGrant(
    info,
    updatedGrant,
    "container-1",
  );
  expect(updatedInfo.remoteInfo?.grants).toEqual([updatedGrant]);
  expect(updatedInfo.remoteInfo?.grantRows).toEqual([
    {
      ...updatedGrant,
      inherited: false,
      sourceContainerId: "container-1",
    },
  ]);

  const appendedInfo = upsertContainerInfoGrant(
    updatedInfo,
    appendedGrant,
    "container-1",
  );
  expect(appendedInfo.remoteInfo?.grants).toEqual([
    updatedGrant,
    appendedGrant,
  ]);
  expect(appendedInfo.remoteInfo?.grantRows).toEqual([
    {
      ...updatedGrant,
      inherited: false,
      sourceContainerId: "container-1",
    },
    {
      ...appendedGrant,
      inherited: false,
      sourceContainerId: "container-1",
    },
  ]);

  const localOnlyInfo = createContainerInfo({ remoteInfo: null });
  expect(
    upsertContainerInfoGrant(localOnlyInfo, appendedGrant, "container-1"),
  ).toBe(localOnlyInfo);
});

test("getContainerInfoShareableGroups excludes stale and directly granted groups", () => {
  const remoteInfo = createContainerInfo().remoteInfo;
  expect(remoteInfo).not.toBeNull();
  if (!remoteInfo) {
    return;
  }

  expect(
    getContainerInfoShareableGroups(remoteInfo).map((group) => group.groupId),
  ).toEqual(["group-2"]);
});

test("getContainerInfoShareableGroups excludes groups without a readable name", () => {
  const remoteInfo = createContainerInfo().remoteInfo;
  if (!remoteInfo) throw new Error("Expected remote container info");
  // A share binds to the signed name the user chose, so a group whose name
  // does not open, or is not hydrated yet, cannot be chosen by name.
  const unreadable = {
    ...createGroup({ current: true, groupId: "group-3", name: "" }),
    nameUnreadable: true,
  };
  const unhydrated = createGroup({
    current: true,
    groupId: "group-4",
    name: "",
  });
  expect(
    getContainerInfoShareableGroups({
      ...remoteInfo,
      groups: [...remoteInfo.groups, unreadable, unhydrated],
    }).map((group) => group.groupId),
  ).toEqual(["group-2"]);
});

test("useExplorerContainerInfo loads info and selects the first ungranted shareable group", async () => {
  const loadContainerInfo = async () => createContainerInfo();
  const view = renderHook(() =>
    useExplorerContainerInfo({
      containerId: "container-1",
      loadContainerInfo,
    }),
  );

  await waitFor(() => {
    expect(
      view.result.current.containerInfo?.remoteInfo?.groups[2]?.groupId,
    ).toBe("group-2");
    expect(view.result.current.draftShareAccessLevel).toBe("write");
    expect(view.result.current.draftShareGroupId).toBe("group-2");
    expect(view.result.current.isLoadingContainerInfo).toBe(false);
  });
});

test("useExplorerContainerInfo reloads when the reload token changes", async () => {
  const requestedContainerIds: string[] = [];
  const loadContainerInfo = async (containerId: string) => {
    requestedContainerIds.push(containerId);
    return requestedContainerIds.length === 1
      ? createContainerInfo({ remoteInfo: null })
      : createContainerInfo();
  };
  const view = renderHook(
    ({ reloadToken }: { reloadToken: string }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        reloadToken,
      }),
    { initialProps: { reloadToken: "local-only" } },
  );

  await waitFor(() => {
    expect(requestedContainerIds).toEqual(["container-1"]);
    expect(view.result.current.containerInfo?.remoteInfo).toBeNull();
  });

  act(() => {
    view.result.current.setDraftShareAccessLevel("admin");
    view.result.current.setDraftShareGroupId("draft-group");
  });

  view.rerender({ reloadToken: "synced" });

  await waitFor(() => {
    expect(requestedContainerIds).toEqual(["container-1", "container-1"]);
    expect(view.result.current.containerInfo?.remoteInfo).not.toBeNull();
    expect(view.result.current.draftShareAccessLevel).toBe("admin");
    expect(view.result.current.draftShareGroupId).toBe("draft-group");
  });
});

test("useExplorerContainerInfo ignores stale requests after the container changes", async () => {
  const firstLoad = createDeferred<ContainerInfo>();
  const secondLoad = createDeferred<ContainerInfo>();
  const requestedContainerIds: string[] = [];
  const loadContainerInfo = (requestedContainerId: string) => {
    requestedContainerIds.push(requestedContainerId);
    return requestedContainerId === "container-1"
      ? firstLoad.promise
      : secondLoad.promise;
  };
  const view = renderHook(
    ({ containerId }: { containerId: string }) =>
      useExplorerContainerInfo({
        containerId,
        loadContainerInfo,
      }),
    { initialProps: { containerId: "container-1" } },
  );

  await waitFor(() => {
    expect(requestedContainerIds).toEqual(["container-1"]);
  });

  view.rerender({ containerId: "container-2" });

  await waitFor(() => {
    expect(requestedContainerIds).toEqual(["container-1", "container-2"]);
  });

  await act(async () => {
    secondLoad.resolve(
      createContainerInfo({
        local: {
          createdAt: "2026-05-18T12:00:00.000Z",
          updatedAt: "2026-05-18T12:30:00.000Z",
        },
      }),
    );
    await secondLoad.promise;
  });

  await waitFor(() => {
    expect(view.result.current.containerInfo?.local.createdAt).toBe(
      "2026-05-18T12:00:00.000Z",
    );
    expect(view.result.current.isLoadingContainerInfo).toBe(false);
  });

  await act(async () => {
    firstLoad.resolve(
      createContainerInfo({
        local: {
          createdAt: "2026-05-18T09:00:00.000Z",
          updatedAt: "2026-05-18T09:30:00.000Z",
        },
      }),
    );
    await firstLoad.promise;
  });

  expect(view.result.current.containerInfo?.local.createdAt).toBe(
    "2026-05-18T12:00:00.000Z",
  );
});

test("useExplorerContainerInfo surfaces loader errors", async () => {
  const loadContainerInfo = async () => {
    throw new Error("failed to load container info");
  };
  const view = renderHook(() =>
    useExplorerContainerInfo({
      containerId: "container-1",
      loadContainerInfo,
    }),
  );

  await waitFor(() => {
    expect(view.result.current.containerInfo).toBeNull();
    expect(view.result.current.containerInfoError).toBe(
      "failed to load container info",
    );
    expect(view.result.current.isLoadingContainerInfo).toBe(false);
  });
});

test("useExplorerContainerInfo preserves optimistic grants when reload fails", async () => {
  let failReload = false;
  const optimisticGrant: ExplorerContainerInfoGrant = {
    accessLevel: "write",
    subjectId: "group-2",
    subjectType: "group",
  };
  const loadContainerInfo = async () => {
    if (failReload) {
      throw new Error("principal policy is not cached");
    }

    return createContainerInfo();
  };
  const view = renderHook(() =>
    useExplorerContainerInfo({
      containerId: "container-1",
      loadContainerInfo,
    }),
  );

  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo?.grants).toEqual([
      {
        accessLevel: "read",
        subjectId: "group-1",
        subjectType: "group",
      },
    ]);
  });

  failReload = true;
  await act(async () => {
    await view.result.current.reloadContainerInfo({ optimisticGrant });
  });

  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo?.grants).toEqual([
      {
        accessLevel: "read",
        subjectId: "group-1",
        subjectType: "group",
      },
      optimisticGrant,
    ]);
    expect(view.result.current.containerInfo?.remoteInfo?.grantRows).toEqual([
      {
        accessLevel: "read",
        inherited: false,
        sourceContainerId: "container-1",
        subjectId: "group-1",
        subjectType: "group",
      },
      {
        ...optimisticGrant,
        inherited: false,
        sourceContainerId: "container-1",
      },
    ]);
    expect(view.result.current.containerInfoError).toBe(
      "principal policy is not cached",
    );
    expect(view.result.current.draftShareGroupId).toBe("");
    expect(view.result.current.isLoadingContainerInfo).toBe(false);
  });
});

test("useExplorerContainerInfo keeps loading false during background reloadToken refreshes", async () => {
  const firstLoad = createDeferred<ContainerInfo>();
  const secondLoad = createDeferred<ContainerInfo>();
  let callCount = 0;
  const loadContainerInfo = () => {
    callCount += 1;
    return callCount === 1 ? firstLoad.promise : secondLoad.promise;
  };
  const view = renderHook(
    ({ reloadToken }: { reloadToken: string }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        reloadToken,
      }),
    { initialProps: { reloadToken: "rev-1" } },
  );

  expect(view.result.current.isLoadingContainerInfo).toBe(true);
  await act(async () => {
    firstLoad.resolve(createContainerInfo());
    await firstLoad.promise;
  });
  expect(view.result.current.isLoadingContainerInfo).toBe(false);

  // Trigger a background reloadToken refresh while the panel is already loaded.
  view.rerender({ reloadToken: "rev-2" });
  await waitFor(() => {
    expect(callCount).toBe(2);
  });
  // Loading must stay false while the background reload is in flight.
  expect(view.result.current.isLoadingContainerInfo).toBe(false);
  expect(view.result.current.containerInfo).not.toBeNull();

  await act(async () => {
    secondLoad.resolve(
      createContainerInfo({
        local: {
          createdAt: "2026-05-18T10:00:00.000Z",
          updatedAt: "2026-05-18T12:00:00.000Z",
        },
      }),
    );
    await secondLoad.promise;
  });
  expect(view.result.current.isLoadingContainerInfo).toBe(false);
  expect(view.result.current.containerInfo?.local.updatedAt).toBe(
    "2026-05-18T12:00:00.000Z",
  );
});

test("useExplorerContainerInfo clears loading when a reloadToken refresh supersedes an in-flight initial load", async () => {
  const firstLoad = createDeferred<ContainerInfo>();
  const secondLoad = createDeferred<ContainerInfo>();
  let callCount = 0;
  const loadContainerInfo = () => {
    callCount += 1;
    return callCount === 1 ? firstLoad.promise : secondLoad.promise;
  };
  const view = renderHook(
    ({ reloadToken }: { reloadToken: string }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        reloadToken,
      }),
    { initialProps: { reloadToken: "rev-1" } },
  );

  expect(view.result.current.isLoadingContainerInfo).toBe(true);
  view.rerender({ reloadToken: "rev-2" });
  await waitFor(() => {
    expect(callCount).toBe(2);
  });
  expect(view.result.current.isLoadingContainerInfo).toBe(true);

  await act(async () => {
    firstLoad.resolve(createContainerInfo());
    await firstLoad.promise;
  });
  // Superseded initial load must not clear loading prematurely.
  expect(view.result.current.isLoadingContainerInfo).toBe(true);

  await act(async () => {
    secondLoad.resolve(createContainerInfo());
    await secondLoad.promise;
  });
  expect(view.result.current.isLoadingContainerInfo).toBe(false);
});

test("transitionContainerInfoReload preserves blocking mode until the superseding quiet reload settles", () => {
  const s1 = transitionContainerInfoReload(
    INITIAL_CONTAINER_INFO_RELOAD_STATE,
    {
      mode: "blocking",
      requestId: 1,
      type: "start",
    },
  );
  expect(isBlockingContainerInfoReload(s1)).toBe(true);
  const s2 = transitionContainerInfoReload(s1, {
    mode: "quiet",
    requestId: 2,
    type: "start",
  });
  expect(isBlockingContainerInfoReload(s2)).toBe(true);
  expect(
    transitionContainerInfoReload(s2, { requestId: 1, type: "settle" }),
  ).toBe(s2);
  expect(
    transitionContainerInfoReload(s2, { requestId: 2, type: "settle" }),
  ).toEqual(INITIAL_CONTAINER_INFO_RELOAD_STATE);
});
