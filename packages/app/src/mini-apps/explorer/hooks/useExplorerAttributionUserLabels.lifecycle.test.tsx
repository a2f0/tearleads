import { afterEach, expect, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import {
  ATTRIBUTION_ORG_ID,
  ATTRIBUTION_PROFILE_ID,
  ATTRIBUTION_SECOND_PROFILE_ID,
  ATTRIBUTION_USER_ID,
  createAttributionProfileDocument,
  createAttributionProjection,
  createAttributionRosterUser,
  createAttributionRuntimeSnapshot,
  createAttributionTearleadsHarness,
  renderAttributionLabelsHook,
  withMockedTearleads,
} from "../../../../test/helpers/explorer-hooks/attributionTestFixtures";

afterEach(() => cleanup());

const singleUserProjection = (profileDocumentId: string, cursor: string) =>
  createAttributionProjection({
    cursor,
    users: [createAttributionRosterUser({ profileDocumentId })],
  });

function createSingleProfileHarness(title: string) {
  return createAttributionTearleadsHarness({
    rows: [
      createAttributionProfileDocument({
        profileDocumentId: ATTRIBUTION_PROFILE_ID,
        title,
      }),
    ],
  });
}

test("59 cold roster profiles cause one local query and zero hydration fanout", async () => {
  const users = Array.from({ length: 59 }, (_, index) =>
    createAttributionRosterUser({
      profileDocumentId: `profile-${index}`,
      userId: `profile-user-${index}`,
    }),
  );
  const harness = createAttributionTearleadsHarness();

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot(),
      projection: createAttributionProjection({ cursor: "cursor-1", users }),
      revision: 1,
    });
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(1));

    expect(harness.list).toHaveBeenCalledWith({ documentKind: "contact" });
    expect(view.result.current(users[0]?.userId)).toBeNull();
    expect(harness.open).toHaveBeenCalledTimes(0);
    expect(harness.requestSync).toHaveBeenCalledTimes(0);
    expect(harness.loadLocalDirectoryAndGroups).toHaveBeenCalledTimes(0);
    expect(harness.loadDirectoryAndGroups).toHaveBeenCalledTimes(0);
  });
});

test("reused-store profile updates repaint while group revisions do not reload", async () => {
  const firstProjection = singleUserProjection(
    ATTRIBUTION_PROFILE_ID,
    "cursor-1",
  );
  const harness = createSingleProfileHarness("Profile User");

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot(),
      projection: firstProjection,
      revision: 1,
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Profile User"),
    );

    view.update({
      projection: {
        ...firstProjection,
        groups: [
          {
            createdAt: "2026-05-20T12:00:00.000Z",
            currentState: null,
            groupId: "group-id",
            isBuiltin: false,
            name: "Writers",
            nameUnreadable: false,
            organizationId: ATTRIBUTION_ORG_ID,
          },
        ],
        readModelCursor: "cursor-2",
      },
      revision: 2,
    });
    await act(async () => Promise.resolve());
    expect(harness.list).toHaveBeenCalledTimes(1);

    act(() => {
      harness.emit(
        createAttributionProfileDocument({
          profileDocumentId: ATTRIBUTION_PROFILE_ID,
          title: "Updated Profile",
        }),
      );
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Updated Profile"),
    );
    expect(harness.list).toHaveBeenCalledTimes(2);
  });
});

test("profile binding changes reject stale local rows and roster removal clears", async () => {
  const harness = createSingleProfileHarness("Stale Profile");

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot(),
      projection: singleUserProjection(ATTRIBUTION_PROFILE_ID, "cursor-1"),
      revision: 1,
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Stale Profile"),
    );

    const secondProjection = singleUserProjection(
      ATTRIBUTION_SECOND_PROFILE_ID,
      "cursor-2",
    );
    view.update({ projection: secondProjection, revision: 2 });
    await waitFor(() => expect(harness.list).toHaveBeenCalledTimes(2));
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();

    act(() => {
      harness.emit(
        createAttributionProfileDocument({
          profileDocumentId: ATTRIBUTION_SECOND_PROFILE_ID,
          title: "Current Profile",
        }),
      );
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Current Profile"),
    );

    view.update({ enabled: false, projection: secondProjection, revision: 2 });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();

    view.update({ enabled: true, projection: secondProjection, revision: 2 });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Current Profile"),
    );

    view.update({
      projection: createAttributionProjection({
        cursor: "cursor-3",
        users: [],
      }),
      revision: 3,
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();

    view.update({ projection: null, revision: 4 });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();
    act(() => {
      harness.emit(
        createAttributionProfileDocument({
          profileDocumentId: ATTRIBUTION_SECOND_PROFILE_ID,
          title: "Must Stay Hidden",
        }),
      );
    });
    await act(async () => Promise.resolve());
    expect(harness.list).toHaveBeenCalledTimes(4);
  });
});

test("auth, database, identity, and domain transitions never render stale names", async () => {
  const harness = createAttributionTearleadsHarness({
    rows: [
      createAttributionProfileDocument({
        profileDocumentId: ATTRIBUTION_PROFILE_ID,
        title: "Scoped Profile",
      }),
    ],
  });
  const firstScope = {};

  await withMockedTearleads(harness.tearleads, async () => {
    const view = renderAttributionLabelsHook({
      appData: createAttributionRuntimeSnapshot({
        domainScope: firstScope,
        userId: "viewer-a",
      }),
      projection: singleUserProjection(ATTRIBUTION_PROFILE_ID, "cursor-1"),
      revision: 1,
    });
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Scoped Profile"),
    );

    view.update({
      appData: createAttributionRuntimeSnapshot({
        domainScope: firstScope,
        isAuthenticated: false,
        userId: "viewer-a",
      }),
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();

    view.update({
      appData: createAttributionRuntimeSnapshot({
        dbStatus: "loading",
        domainScope: firstScope,
        userId: "viewer-b",
      }),
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();

    view.update({
      appData: createAttributionRuntimeSnapshot({
        domainScope: {},
        userId: "viewer-b",
      }),
    });
    expect(view.result.current(ATTRIBUTION_USER_ID)).toBeNull();
    await waitFor(() =>
      expect(view.result.current(ATTRIBUTION_USER_ID)).toBe("Scoped Profile"),
    );
    expect(harness.list).toHaveBeenCalledTimes(2);
  });
});
