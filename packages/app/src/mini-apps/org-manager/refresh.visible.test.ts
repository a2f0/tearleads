import { expect, test } from "bun:test";
import {
  type DataUsageRefreshOptions,
  type DirectoryRefreshOptions,
  type GroupDetailsRefreshOptions,
  type RefreshBehaviorOptions,
  refreshOrgManagerVisibleData,
} from "./refresh";
import type { OrgManagerView } from "./routes";

function createRefreshHarness(
  view: OrgManagerView,
  isCurrent = true,
  selectedGroupIdAfterDirectory: string | null = "group-after-directory",
) {
  const calls: string[] = [];
  const directoryOptions: DirectoryRefreshOptions[] = [];
  const grantOptions: Array<RefreshBehaviorOptions | undefined> = [];
  let selectedGroupId: string | null = "group-before-directory";
  let selectedUserId = "user-before-directory";

  return {
    calls,
    directoryOptions,
    grantOptions,
    refresh: () =>
      refreshOrgManagerVisibleData({
        getSelectedGroupId: () => selectedGroupId,
        getSelectedUserId: () => selectedUserId,
        isCurrentRequest: () => isCurrent,
        refreshDataUsage: async (_options?: DataUsageRefreshOptions) => {
          calls.push("usage");
        },
        refreshDirectoryAndGroups: async (
          options: DirectoryRefreshOptions = {},
        ) => {
          calls.push("directory");
          directoryOptions.push(options);
          selectedGroupId = selectedGroupIdAfterDirectory;
          selectedUserId = "user-after-directory";
          // What a directory read says that a newer one overtook.
          return { didLoad: false as const, groupId: null };
        },
        refreshGrants: async (options?: RefreshBehaviorOptions) => {
          calls.push("grants");
          grantOptions.push(options);
        },
        refreshOrganizationPolicyHistory: async (
          _options?: RefreshBehaviorOptions,
        ) => {
          calls.push("organization");
        },
        refreshSelectedGroupDetails: async (
          groupId: string | null,
          _options?: GroupDetailsRefreshOptions,
        ) => {
          calls.push(`group:${groupId}`);
        },
        refreshSelectedUserDetail: async (
          userId: string | null,
          _options?: GroupDetailsRefreshOptions,
        ) => {
          calls.push(`user:${userId}`);
        },
        view,
      }),
  };
}

const visibleRefreshCases: ReadonlyArray<{
  expectedCalls: string[];
  view: OrgManagerView;
}> = [
  {
    expectedCalls: ["directory", "user:user-after-directory"],
    view: "directory",
  },
  {
    expectedCalls: ["directory", "group:group-after-directory", "grants"],
    view: "groups",
  },
  {
    expectedCalls: ["directory", "organization"],
    view: "organization",
  },
  { expectedCalls: ["directory", "usage"], view: "usage" },
  { expectedCalls: ["directory"], view: "billing" },
  { expectedCalls: ["directory"], view: "menu" },
];

for (const { expectedCalls, view } of visibleRefreshCases) {
  test(`manual ${view} refresh loads only visible data`, async () => {
    const harness = createRefreshHarness(view);

    await harness.refresh();

    expect(harness.calls).toEqual(expectedCalls);
    expect(harness.grantOptions).toEqual(
      view === "groups" ? [{ clearError: false, manageLoading: false }] : [],
    );
    expect(harness.directoryOptions).toEqual([
      {
        clearError: false,
        manageLoading: false,
        ...(view === "groups" ? { skipNextGroupDetailsEffect: true } : {}),
      },
    ]);
  });
}

test.each(["directory", "grants", "groups", "organization", "usage"] as const)(
  "a replaced %s refresh leaves the details alone",
  async (view) => {
    const harness = createRefreshHarness(view, false);

    await harness.refresh();

    expect(harness.calls).toEqual(["directory"]);
  },
);

test("manual groups refresh skips grants when no group is open", async () => {
  const harness = createRefreshHarness("groups", true, null);

  await harness.refresh();

  expect(harness.calls).toEqual(["directory", "group:null"]);
  expect(harness.grantOptions).toEqual([]);
});

test("manual grants refresh retains the broad directory reconcile", async () => {
  const harness = createRefreshHarness("grants");

  await harness.refresh();

  expect(harness.calls).toEqual(["directory", "grants"]);
  expect(harness.grantOptions).toEqual([
    { clearError: false, manageLoading: false },
  ]);
  expect(harness.directoryOptions).toEqual([
    {
      clearError: false,
      manageLoading: false,
    },
  ]);
});
