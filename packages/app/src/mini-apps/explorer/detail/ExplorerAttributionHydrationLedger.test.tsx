import { beforeAll, expect, jest, test } from "bun:test";
import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { DATABASE_BUSY_RUN_LIMIT } from "@tearleads/client-sdk/sqlite";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  createAttributionDirectoryProjection,
  createAttributionRosterUser,
  createAttributionRuntimeSnapshot,
  deriveAttributionTestRosterSlot,
  installAttributionHydrationHarness,
} from "../../../../test/helpers/explorer/attributionHydrationFixtures";
import { useExplorerAttributionProfileHydration } from "../hooks/useExplorerOrganizationPresentation";

const DOMAIN_SCOPE = {};
let rosterProfileSystemSlot = "";

beforeAll(async () => {
  rosterProfileSystemSlot = await deriveAttributionTestRosterSlot();
});

test("the contributor cap survives disablement and projection changes", async () => {
  const users = Array.from({ length: 33 }, (_, index) =>
    createAttributionRosterUser(index),
  );
  const harness = installAttributionHydrationHarness({
    remoteSync: async (documentId) => Boolean(documentId),
    rosterProfileSystemSlot,
  });
  const { open } = harness;
  try {
    const appData = createAttributionRuntimeSnapshot({
      domainScope: DOMAIN_SCOPE,
    });
    const view = renderHook(
      (props: {
        enabled: boolean;
        readModelProjection: OrganizationDirectoryAndGroups;
        revision: number;
      }) =>
        useExplorerAttributionProfileHydration({
          appData,
          enabled: props.enabled,
          readModelProjection: props.readModelProjection,
          readModelRevision: props.revision,
        }),
      {
        initialProps: {
          enabled: true,
          readModelProjection: createAttributionDirectoryProjection(users, {
            cursor: "cursor-1",
          }),
          revision: 1,
        },
      },
    );
    act(() =>
      view.result.current({
        contributorUserIds: users.slice(0, 32).map((user) => user.userId),
        documentId: "document-a",
      }),
    );
    await waitFor(() => expect(open).toHaveBeenCalledTimes(32));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

    const requestOverflowContributor = async (expectedOpenCount: number) => {
      act(() =>
        view.result.current({
          contributorUserIds: [users[32]?.userId ?? ""],
          documentId: "document-a",
        }),
      );
      await waitFor(() =>
        expect(open).toHaveBeenCalledTimes(expectedOpenCount),
      );
      expect(open).not.toHaveBeenCalledWith(
        expect.objectContaining({ documentId: "profile-32" }),
      );
    };

    view.rerender({
      enabled: false,
      readModelProjection: createAttributionDirectoryProjection(users, {
        cursor: "cursor-1",
      }),
      revision: 1,
    });
    view.rerender({
      enabled: true,
      readModelProjection: createAttributionDirectoryProjection(users, {
        cursor: "cursor-1",
      }),
      revision: 1,
    });
    await requestOverflowContributor(64);

    const revisedUsers = users.map((user, index) =>
      index === 0 ? { ...user, profileDocumentId: "profile-0-next" } : user,
    );
    view.rerender({
      enabled: true,
      readModelProjection: createAttributionDirectoryProjection(revisedUsers, {
        cursor: "cursor-2",
      }),
      revision: 2,
    });
    await requestOverflowContributor(96);
  } finally {
    harness.restore();
  }
});

// #3360: a pull the worker refuses behind another tab's transaction used to
// spend all three attempts at once and keep the profile reserved for the
// rest of the scope, so its attribution never resolved.
test("a profile refused as busy spends no attempt and is requested again", async () => {
  jest.useFakeTimers();
  const pulls = new Map<string, number>();
  const harness = installAttributionHydrationHarness({
    remoteSync: async (documentId) => {
      pulls.set(documentId, (pulls.get(documentId) ?? 0) + 1);
      if (documentId === "profile-1") {
        throw new Error(DATABASE_TRANSACTION_BUSY_MESSAGE);
      }
      return true;
    },
    rosterProfileSystemSlot,
  });
  try {
    const view = renderHook(() =>
      useExplorerAttributionProfileHydration({
        appData: createAttributionRuntimeSnapshot({
          domainScope: DOMAIN_SCOPE,
        }),
        enabled: true,
        readModelProjection: createAttributionDirectoryProjection(
          [createAttributionRosterUser(0), createAttributionRosterUser(1)],
          { cursor: "cursor-1" },
        ),
        readModelRevision: 1,
      }),
    );
    try {
      act(() =>
        view.result.current({
          contributorUserIds: ["profile-user-0", "profile-user-1"],
          documentId: "document-a",
        }),
      );

      await act(async () => {
        await jest.advanceTimersByTimeAsync(DATABASE_BUSY_RUN_LIMIT * 100);
      });
      expect(pulls.get("profile-1")).toBe(DATABASE_BUSY_RUN_LIMIT);
      // Nothing requests it again: the pause after the refusals does.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(
          1_000 + DATABASE_BUSY_RUN_LIMIT * 100,
        );
      });
      expect(pulls.get("profile-1")).toBe(2 * DATABASE_BUSY_RUN_LIMIT);
      expect(pulls.get("profile-0")).toBe(1);
      // Refusals stay in the local log and out of diagnostics.
      expect(harness.logged).toHaveLength(2);
      expect(harness.reported).toEqual([]);
    } finally {
      view.unmount();
    }
  } finally {
    jest.useRealTimers();
    harness.restore();
  }
});
