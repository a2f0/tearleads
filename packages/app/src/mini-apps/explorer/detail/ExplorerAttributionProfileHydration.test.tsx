import { beforeAll, expect, test } from "bun:test";
import type {
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import {
  ATTRIBUTION_OTHER_ORG_ID,
  createAttributionDirectoryProjection,
  createAttributionRosterUser,
  createAttributionRuntimeSnapshot,
  deriveAttributionTestRosterSlot,
  installAttributionHydrationHarness,
} from "../../../../test/helpers/explorer/attributionHydrationFixtures";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { useExplorerAttributionProfileHydration } from "../hooks/useExplorerOrganizationPresentation";

let rosterProfileSystemSlot = "";

beforeAll(async () => {
  rosterProfileSystemSlot = await deriveAttributionTestRosterSlot();
});

function installHarnesses(
  initiallyReady: boolean,
  remoteSync?: (documentId: string) => Promise<boolean>,
) {
  return installAttributionHydrationHarness({
    initiallyReady,
    ...(remoteSync !== undefined ? { remoteSync } : {}),
    rosterProfileSystemSlot,
  });
}

function renderHydrationHook(
  users: ReadonlyArray<OrganizationDirectoryUser>,
  appData: RuntimeSnapshot = createAttributionRuntimeSnapshot(),
) {
  return renderHook(() =>
    useExplorerAttributionProfileHydration({
      appData,
      enabled: true,
      readModelProjection: createAttributionDirectoryProjection(users),
      readModelRevision: 1,
    }),
  );
}

function renderAutoHydrationHook(
  getAppData: () => RuntimeSnapshot,
  readModelProjection: OrganizationDirectoryAndGroups,
) {
  return renderHook(() => {
    const requestHydration = useExplorerAttributionProfileHydration({
      appData: getAppData(),
      enabled: true,
      readModelProjection,
      readModelRevision: 1,
    });
    useEffect(() => {
      requestHydration({
        contributorUserIds: ["profile-user-0"],
        documentId: "selected-document-id",
      });
    }, [requestHydration]);
  });
}

test("attribution hydration retries as prerequisites become ready", async () => {
  const harness = installHarnesses(false);
  let appData = createAttributionRuntimeSnapshot({
    syncPrerequisitesReady: false,
  });
  try {
    const view = renderAutoHydrationHook(
      () => appData,
      createAttributionDirectoryProjection([createAttributionRosterUser(0)]),
    );
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(0);
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
    act(() => harness.containers.setReady(true));
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(0);
    appData = createAttributionRuntimeSnapshot();
    view.rerender();
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(1));
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
    expect(harness.requestRemoteSyncAndWait).toHaveBeenCalledTimes(1);
  } finally {
    harness.restore();
  }
});

test("attribution hydration retries when a ready store gains its system container", async () => {
  const harness = installHarnesses(true);
  harness.containers.setContainerAvailable(false);
  const appData = createAttributionRuntimeSnapshot();
  const readModelProjection = createAttributionDirectoryProjection([
    createAttributionRosterUser(0),
  ]);
  try {
    renderAutoHydrationHook(() => appData, readModelProjection);
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(0);
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
    act(() => harness.containers.setContainerAvailable(true));
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(1));
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
    expect(harness.requestRemoteSyncAndWait).toHaveBeenCalledTimes(1);
  } finally {
    harness.restore();
  }
});

test("each document keeps its own bounded attribution hydration selection", async () => {
  const users = Array.from({ length: 65 }, (_, index) =>
    createAttributionRosterUser(index),
  );
  const harness = installHarnesses(true);
  try {
    const view = renderHydrationHook(users);
    const contributorUserIds = users.map((user) => user.userId);
    act(() =>
      view.result.current({ contributorUserIds, documentId: "document-a" }),
    );
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(32));
    act(() =>
      view.result.current({ contributorUserIds, documentId: "document-a" }),
    );
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(32);
    act(() =>
      view.result.current({
        contributorUserIds: contributorUserIds.slice(0, 33),
        documentId: "document-b",
      }),
    );
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(32);
    act(() =>
      view.result.current({ contributorUserIds, documentId: "document-a" }),
    );
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(32);
  } finally {
    harness.restore();
  }
});

test("a shared profile retains its slot in a full hydration selection", async () => {
  const harness = installHarnesses(true);
  const users = Array.from({ length: 33 }, (_, index) =>
    createAttributionRosterUser(index),
  );
  try {
    const view = renderHydrationHook(users);
    act(() =>
      view.result.current({
        contributorUserIds: ["profile-user-0"],
        documentId: "document-a",
      }),
    );
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(1));
    act(() =>
      view.result.current({
        contributorUserIds: users.map((user) => user.userId),
        documentId: "document-b",
      }),
    );
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(32));
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
    expect(harness.requestRemoteSyncAndWait).toHaveBeenCalledTimes(32);
    expect(harness.open).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: "profile-0" }),
      { remoteSyncMode: "on-demand" },
    );
    expect(harness.open).not.toHaveBeenCalledWith(
      expect.objectContaining({ documentId: "profile-32" }),
      expect.anything(),
    );
  } finally {
    harness.restore();
  }
});

test("an organization switch invalidates pending container resolution", async () => {
  const harness = installHarnesses(true);
  const user = createAttributionRosterUser(0);
  try {
    const view = renderHook(
      (props: {
        appData: RuntimeSnapshot;
        readModelProjection: OrganizationDirectoryAndGroups;
      }) =>
        useExplorerAttributionProfileHydration({
          appData: props.appData,
          enabled: true,
          readModelProjection: props.readModelProjection,
          readModelRevision: 1,
        }),
      {
        initialProps: {
          appData: createAttributionRuntimeSnapshot(),
          readModelProjection: createAttributionDirectoryProjection([user]),
        },
      },
    );
    act(() =>
      view.result.current({
        contributorUserIds: [user.userId],
        documentId: "document-a",
      }),
    );
    view.rerender({
      appData: createAttributionRuntimeSnapshot({
        containerId: "other-root-id",
        organizationId: ATTRIBUTION_OTHER_ORG_ID,
      }),
      readModelProjection: createAttributionDirectoryProjection([user], {
        organizationId: ATTRIBUTION_OTHER_ORG_ID,
      }),
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(harness.open).toHaveBeenCalledTimes(0);
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
  } finally {
    harness.restore();
  }
});

test("unmount invalidates pending container resolution", async () => {
  const harness = installHarnesses(true);
  const user = createAttributionRosterUser(0);
  try {
    const view = renderHydrationHook([user]);
    act(() =>
      view.result.current({
        contributorUserIds: [user.userId],
        documentId: "document-a",
      }),
    );
    view.unmount();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(harness.open).toHaveBeenCalledTimes(0);
    expect(harness.containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
  } finally {
    harness.restore();
  }
});

test("profile sync exhausts each binding once per hydration scope", async () => {
  const attemptsByDocumentId = new Map<string, number>();
  const harness = installHarnesses(true, async (documentId) => {
    const attempts = (attemptsByDocumentId.get(documentId) ?? 0) + 1;
    attemptsByDocumentId.set(documentId, attempts);
    return documentId === "profile-0" && attempts === 2;
  });
  try {
    const view = renderHydrationHook([
      createAttributionRosterUser(0),
      createAttributionRosterUser(1),
    ]);
    act(() =>
      view.result.current({
        contributorUserIds: ["profile-user-0", "profile-user-1"],
        documentId: "document-a",
      }),
    );
    await waitFor(() => expect(attemptsByDocumentId.get("profile-1")).toBe(3));
    await act(async () => Promise.resolve());
    act(() =>
      view.result.current({
        contributorUserIds: ["profile-user-1"],
        documentId: "document-a",
      }),
    );
    await act(async () => Promise.resolve());
    expect(harness.requestRemoteSyncAndWait).toHaveBeenCalledTimes(5);
    expect(attemptsByDocumentId.get("profile-0")).toBe(2);
    expect(attemptsByDocumentId.get("profile-1")).toBe(3);
  } finally {
    harness.restore();
  }
});

test("a later-page disabled contributor cannot displace a selected profile", async () => {
  const harness = installHarnesses(true);
  const users = Array.from({ length: 33 }, (_, index) =>
    createAttributionRosterUser(index, index === 32 ? "disabled" : "active"),
  );
  try {
    const view = renderHydrationHook(users);
    act(() =>
      view.result.current({
        contributorUserIds: users.slice(0, 32).map((user) => user.userId),
        documentId: "document-a",
      }),
    );
    await waitFor(() => expect(harness.open).toHaveBeenCalledTimes(32));
    act(() =>
      view.result.current({
        contributorUserIds: [users[32]?.userId ?? ""],
        documentId: "document-a",
      }),
    );
    await act(async () => Promise.resolve());
    expect(harness.open).toHaveBeenCalledTimes(32);
  } finally {
    harness.restore();
  }
});
