import { expect, test } from "bun:test";
import type {
  ContainerInfo,
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  render,
  renderHook,
  waitFor,
  within,
} from "@testing-library/react";
import { createElement } from "react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../../test/helpers/compactTableFold";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import {
  EXPLORER_LABELS,
  getExplorerContainerInfoEventLabel,
} from "../../labels";
import { compactId } from "../compactId";
import {
  ExplorerContainerInfoSecuritySection,
  ExplorerContainerInfoSyncCursorsSection,
} from "./ExplorerContainerInfoSecuritySyncSections";
import { useExplorerContainerInfo } from "./ExplorerContainerInfoState";

type Groups = ReadonlyArray<OrganizationGroupSummary>;

function group(groupId: string, name: string): OrganizationGroupSummary {
  return {
    createdAt: "2026-05-18T00:00:00.000Z",
    currentState: {
      keyEpoch: 1,
      keyFingerprint: `${groupId}-key-fingerprint`,
      memberCount: 1,
      stateHash: `${groupId}-state`,
      version: 1,
    },
    groupId,
    isBuiltin: name === "Admins",
    name,
    nameUnreadable: false,
    organizationId: "org-1",
  };
}

function containerInfo(): ContainerInfo {
  return {
    local: { createdAt: null, updatedAt: null },
    remoteInfo: {
      grantRows: [],
      grants: [],
      groups: [group("group-1", "Admins"), group("group-2", "Writers")],
      syncCursors: [],
    },
  };
}

function readModel(): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId: "org-1",
      profileDocumentId: null,
      users: [],
    },
    groups: [group("group-1", "Admins"), group("group-2", "Authors")],
    memberGroupId: "members-group",
    readModelCursor: "cursor-after",
  };
}

test("projection repaint replaces groups and authoritative purge without reloading", async () => {
  let loadCount = 0;
  const scope = {};
  const loadContainerInfo = async () => {
    loadCount += 1;
    return containerInfo();
  };
  const view = renderHook(
    (props: {
      projection: OrganizationDirectoryAndGroups | null;
      revision: number;
      scope: object | null;
    }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        organizationReadModelProjection: props.projection,
        organizationReadModelRevision: props.revision,
        organizationReadModelScope: props.scope,
      }),
    {
      initialProps: {
        projection: null as OrganizationDirectoryAndGroups | null,
        revision: 0,
        scope,
      },
    },
  );
  await waitFor(() => {
    expect(
      view.result.current.containerInfo?.remoteInfo?.groups.map(
        (entry) => entry.name,
      ),
    ).toEqual(["Admins", "Writers"]);
  });
  act(() => view.result.current.setDraftShareGroupId("group-2"));
  view.rerender({ projection: readModel(), revision: 1, scope });
  await waitFor(() => {
    expect(
      view.result.current.containerInfo?.remoteInfo?.groups.map(
        (entry) => entry.name,
      ),
    ).toEqual(["Admins", "Authors"]);
  });
  expect(view.result.current.draftShareGroupId).toBe("group-2");
  expect(loadCount).toBe(1);

  view.rerender({ projection: null, revision: 2, scope });
  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo?.groups).toEqual([]);
    expect(view.result.current.draftShareGroupId).toBe("");
  });
  expect(loadCount).toBe(1);
});

test("revision-zero exact-scope transition hides stale container presentation and resets drafts", async () => {
  const firstScope = {};
  const secondScope = {};
  let resolveSecondLoad: (info: ContainerInfo) => void = () => undefined;
  const secondLoad = new Promise<ContainerInfo>((resolve) => {
    resolveSecondLoad = resolve;
  });
  let loadCount = 0;
  const loadContainerInfo = () => {
    loadCount += 1;
    return loadCount === 1 ? Promise.resolve(containerInfo()) : secondLoad;
  };
  const view = renderHook(
    (props: {
      projection: OrganizationDirectoryAndGroups | null;
      revision: number;
      scope: object | null;
    }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        organizationReadModelProjection: props.projection,
        organizationReadModelRevision: props.revision,
        organizationReadModelScope: props.scope,
      }),
    {
      initialProps: {
        projection: readModel() as OrganizationDirectoryAndGroups | null,
        revision: 1,
        scope: firstScope as object | null,
      },
    },
  );
  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo).not.toBeNull();
  });
  act(() => view.result.current.setDraftShareGroupId("group-2"));

  view.rerender({ projection: null, revision: 0, scope: secondScope });
  expect(view.result.current.containerInfo).toBeNull();
  expect(view.result.current.draftShareGroupId).toBe("");

  await waitFor(() => expect(loadCount).toBe(2));
  const secondInfo = containerInfo();
  if (!secondInfo.remoteInfo) {
    throw new Error("expected remote container info");
  }
  resolveSecondLoad({
    ...secondInfo,
    remoteInfo: {
      ...secondInfo.remoteInfo,
      groups: [group("group-3", "Readers")],
    },
  });
  await waitFor(() => {
    expect(
      view.result.current.containerInfo?.remoteInfo?.groups.map(
        (entry) => entry.name,
      ),
    ).toEqual(["Readers"]);
  });

  view.rerender({ projection: null, revision: 0, scope: null });
  expect(view.result.current.containerInfo).toBeNull();
  expect(view.result.current.draftShareGroupId).toBe("");
  await act(async () => Promise.resolve());
  expect(loadCount).toBe(2);
});

test("an offline loader change keeps cached container presentation", async () => {
  const scope = {};
  let loadCount = 0;
  const view = renderHook(
    (props: { loadContainerInfo: () => Promise<ContainerInfo> }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo: props.loadContainerInfo,
        organizationReadModelProjection: null,
        organizationReadModelRevision: 0,
        organizationReadModelScope: scope,
      }),
    {
      initialProps: {
        loadContainerInfo: async () => {
          loadCount += 1;
          return containerInfo();
        },
      },
    },
  );
  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo).not.toBeNull();
  });

  view.rerender({
    loadContainerInfo: async () => {
      loadCount += 1;
      return { ...containerInfo(), remoteInfo: null };
    },
  });
  await act(async () => Promise.resolve());
  expect(loadCount).toBe(1);
  expect(view.result.current.containerInfo?.remoteInfo).not.toBeNull();
});

function securitySyncRemoteInfo(): NonNullable<ContainerInfo["remoteInfo"]> {
  return {
    grantRows: [],
    grants: [],
    groups: [],
    security: {
      currentContainerKeyEpoch: 1,
      currentContainerKeyEpochId: "container-key-epoch-1",
      currentManifestHash: "container-manifest-hash",
      currentManifestHistoryCount: 2,
      currentParentContainerKeyEpochId: null,
      currentReferencedPrincipalCount: 1,
      path: [
        {
          containerId: "container-1",
          containerKeyEpoch: 3,
          containerKeyEpochId: "container-key-epoch-1",
          directGrantCount: 1,
          eventHash: "event-hash-1",
          keyEpochHash: "key-epoch-hash-1",
          keyTargetHash: "key-target-hash-1",
          manifestHash: "container-manifest-hash",
          manifestHistoryCount: 2,
          parentContainerId: null,
          parentManifestHash: null,
          recipientTargetCount: 1,
          referencedPrincipalCount: 1,
          wrapCount: 1,
        },
      ],
      pathLength: 1,
    },
    syncCursors: [
      {
        label: "Container contents",
        laneId: "container-1",
        laneKind: "container-contents",
        savedAt: null,
        watermarkId: null,
        watermarkUpdatedAt: null,
      },
    ],
  };
}

// On a phone the security path and sync cursor tables fold every column after
// the first into a muted second line; every value must still be on screen.
test("folded security path rows keep manifest, key epoch, and counts", () => {
  const restoreLayout = mockPhoneRoutedLayout();
  try {
    const view = render(
      createElement(ExplorerContainerInfoSecuritySection, {
        containerNamesById: new Map([["container-1", "Documents"]]),
        remoteInfo: securitySyncRemoteInfo(),
      }),
    );
    const table = view.getByRole("table", {
      name: EXPLORER_LABELS.containerInfoPathHeading,
    });

    expect(table.querySelectorAll("thead th")).toHaveLength(1);
    expect(within(table).getByText("Documents")).toBeTruthy();
    const [fields] = getFoldedSecondaryTexts(table);
    expect(fields?.[0]).toBe(
      `${EXPLORER_LABELS.containerInfoManifestColumn}: ${compactId("container-manifest-hash")} · ${getExplorerContainerInfoEventLabel(compactId("event-hash-1"))}`,
    );
    expect(fields?.[1]).toBe(
      `${EXPLORER_LABELS.containerInfoSecurityKeyEpochRow}: 3 / ${compactId("container-key-epoch-1")}`,
    );
    expect(fields?.[2]).toStartWith(
      `${EXPLORER_LABELS.containerInfoRecipientsColumn}: `,
    );
  } finally {
    cleanup();
    restoreLayout();
  }
});

test("folded sync cursor rows keep the cursor and saved times", () => {
  const restoreLayout = mockPhoneRoutedLayout();
  try {
    const view = render(
      createElement(ExplorerContainerInfoSyncCursorsSection, {
        remoteInfo: securitySyncRemoteInfo(),
      }),
    );
    const table = view.getByRole("table", {
      name: EXPLORER_LABELS.containerInfoSyncCursorsHeading,
    });

    expect(table.querySelectorAll("thead th")).toHaveLength(1);
    expect(within(table).getByText("Container contents")).toBeTruthy();
    expect(getFoldedSecondaryTexts(table)).toEqual([
      [
        `${EXPLORER_LABELS.containerInfoCursorColumn}: ${EXPLORER_LABELS.containerInfoNoLocalCursor}`,
        `${EXPLORER_LABELS.containerInfoSavedColumn}: -`,
      ],
    ]);
  } finally {
    cleanup();
    restoreLayout();
  }
});

const RENDER_SCOPE = {};

/**
 * Renders the panel's state over loads whose groups arrive on request. `loads`
 * has one entry for each load that was asked for group names, and `loaded`
 * counts every load.
 */
function renderInfo(projection: OrganizationDirectoryAndGroups | null = null) {
  const info = containerInfo();
  const remoteInfo = info.remoteInfo as NonNullable<typeof info.remoteInfo>;
  const loads: Array<ReturnType<typeof Promise.withResolvers<Groups>>> = [];
  const loaded = { count: 0 };
  const loadContainerInfo: LoadContainerInfo = async (_id, onGroupsLoading) => {
    loaded.count += 1;
    if (onGroupsLoading) {
      const groups = Promise.withResolvers<Groups>();
      loads.push(groups);
      onGroupsLoading(groups.promise);
    }
    return { ...info, remoteInfo: { ...remoteInfo, groups: [] } };
  };
  const view = renderHook(
    (props: {
      projection: OrganizationDirectoryAndGroups | null;
      reloadToken: string;
    }) =>
      useExplorerContainerInfo({
        containerId: "container-1",
        loadContainerInfo,
        organizationReadModelProjection: props.projection,
        organizationReadModelRevision: props.projection ? 1 : 0,
        organizationReadModelScope: RENDER_SCOPE,
        reloadToken: props.reloadToken,
      }),
    { initialProps: { projection, reloadToken: "rev-1" } },
  );
  const groupNames = () =>
    view.result.current.containerInfo?.remoteInfo?.groups.map(
      (group) => group.name,
    );
  return { groupNames, loaded, loads, view };
}

test("container info shows before its group names arrive", async () => {
  const { groupNames, loads, view } = renderInfo();
  await waitFor(() => {
    expect(view.result.current.containerInfo?.remoteInfo).toBeTruthy();
  });
  expect(view.result.current.isLoadingContainerInfo).toBe(false);
  expect(groupNames()).toEqual([]);
  expect(view.result.current.draftShareGroupId).toBe("");

  await act(async () => loads[0]?.resolve([group("group-2", "Writers")]));
  expect(groupNames()).toEqual(["Writers"]);
});

test("a refresh keeps the group names on screen until newer ones arrive", async () => {
  const { groupNames, loads, view } = renderInfo();
  await waitFor(() => expect(loads).toHaveLength(1));
  await act(async () => loads[0]?.resolve([group("group-2", "Writers")]));

  view.rerender({ projection: null, reloadToken: "rev-2" });
  await waitFor(() => expect(loads).toHaveLength(2));
  await act(async () => {});
  expect(groupNames()).toEqual(["Writers"]);
  await act(async () => loads[1]?.resolve([group("group-2", "Authors")]));
  expect(groupNames()).toEqual(["Authors"]);
});

test("names from a superseded load never replace newer ones", async () => {
  const { groupNames, loads, view } = renderInfo();
  await waitFor(() => expect(loads).toHaveLength(1));
  view.rerender({ projection: null, reloadToken: "rev-2" });
  await waitFor(() => expect(loads).toHaveLength(2));
  await act(async () => loads[1]?.resolve([group("group-2", "Authors")]));
  await act(async () => loads[0]?.resolve([group("group-2", "Writers")]));
  expect(groupNames()).toEqual(["Authors"]);
});

test("a failed group load is reported beside the container info", async () => {
  const { loads, view } = renderInfo();
  await waitFor(() => expect(loads).toHaveLength(1));
  await act(async () => loads[0]?.reject(new Error("groups unavailable")));
  expect(view.result.current.containerInfoError).toBe("groups unavailable");
  expect(view.result.current.containerInfo?.remoteInfo).toBeTruthy();
});

test("a failure to load group names stays on screen until they load", async () => {
  const { loads, view } = renderInfo();
  const shownErrors = new Set<string | null>();
  const refresh = (reloadToken: string) =>
    act(async () => view.rerender({ projection: null, reloadToken }));
  const error = () => view.result.current.containerInfoError;
  await waitFor(() => expect(loads).toHaveLength(1));
  await act(async () => loads[0]?.reject(new Error("names are away")));
  await refresh("rev-2");
  shownErrors.add(error());
  await act(async () => loads[1]?.reject(new Error("names are away")));
  await refresh("rev-3");
  shownErrors.add(error());
  expect([...shownErrors]).toEqual(["names are away"]);
  await act(async () => loads[2]?.resolve([group("group-2", "Writers")]));
  expect(error()).toBeNull();
});

test("no group names are loaded while live names stand in for them", async () => {
  const { groupNames, loaded, loads, view } = renderInfo(readModel());
  await waitFor(() => expect(groupNames()).toEqual(["Admins", "Authors"]));
  expect(loaded.count).toBe(1);
  expect(loads).toHaveLength(0);

  view.rerender({ projection: readModel(), reloadToken: "rev-2" });
  await waitFor(() => expect(loaded.count).toBe(2));
  await act(async () => {});
  expect(loads).toHaveLength(0);
  expect(groupNames()).toEqual(["Admins", "Authors"]);
  expect(view.result.current.containerInfoError).toBeNull();
});

test("live group names outlast this load's names and its failure", async () => {
  for (const settle of ["resolve", "reject"] as const) {
    const { groupNames, loads, view } = renderInfo();
    await waitFor(() => expect(loads).toHaveLength(1));
    // The live names arrive while this load's names are still on their way.
    view.rerender({ projection: readModel(), reloadToken: "rev-1" });
    await waitFor(() => expect(groupNames()).toEqual(["Admins", "Authors"]));
    await act(async () => {
      if (settle === "resolve") loads[0]?.resolve([group("group-9", "Old")]);
      else loads[0]?.reject(new Error("groups unavailable"));
    });
    expect(groupNames()).toEqual(["Admins", "Authors"]);
    expect(view.result.current.containerInfoError).toBeNull();
    cleanup();
  }
});

test("live group names clear an earlier failure to load them", async () => {
  const { groupNames, loads, view } = renderInfo();
  await waitFor(() => expect(loads).toHaveLength(1));
  await act(async () => loads[0]?.reject(new Error("groups unavailable")));
  expect(view.result.current.containerInfoError).toBe("groups unavailable");
  view.rerender({ projection: readModel(), reloadToken: "rev-1" });
  await waitFor(() => expect(groupNames()).toEqual(["Admins", "Authors"]));
  expect(view.result.current.containerInfoError).toBeNull();
  // The failure does not come back when the live names go away.
  view.rerender({ projection: null, reloadToken: "rev-1" });
  expect(view.result.current.containerInfoError).toBeNull();
});

test("a failure that live group names made irrelevant never shows later", async () => {
  const { groupNames, loads, view } = renderInfo();
  await waitFor(() => expect(loads).toHaveLength(1));
  view.rerender({ projection: readModel(), reloadToken: "rev-1" });
  await waitFor(() => expect(groupNames()).toEqual(["Admins", "Authors"]));
  await act(async () => loads[0]?.reject(new Error("groups unavailable")));
  view.rerender({ projection: null, reloadToken: "rev-1" });
  expect(view.result.current.containerInfoError).toBeNull();
});
