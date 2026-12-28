import { expect, test } from "bun:test";
import { mergeOrganizationPolicyHistoryPage } from "./organizationPolicyHistoryPages";
import {
  ADA_REMOVED,
  ALICE_ADDED,
  groupChange,
  groupEntry,
  NAMES,
  organizationEntry,
  organizationHistory,
} from "./policyHistory.testFixtures";
import {
  describePolicyChanges,
  getPolicyHistoryRows,
  getPolicyMembershipChanges,
  type PolicyHistoryEntry,
} from "./policyHistoryEntries";
import { transitionPolicyHistoryHydration } from "./policyHistoryHydrationState";
import { POLICY_HISTORY_LABELS } from "./policyHistoryLabels";

function describeEntry(
  entry: PolicyHistoryEntry,
  previousKeyEpoch: number | null = null,
): readonly string[] {
  return describePolicyChanges({ entry, previousKeyEpoch }, NAMES).changes;
}

test("an updated group's changes are named one by one", () => {
  const entry = organizationEntry(2, {
    groupChanges: [
      groupChange({
        changes: [
          ALICE_ADDED,
          { ...ALICE_ADDED, nextRole: "admin", userId: "admin-user" },
          {
            changeType: "role_changed",
            nextRole: "member",
            previousRole: "admin",
            userId: "other-user",
          },
          {
            changeType: "removed",
            nextRole: null,
            previousRole: "member",
            userId: "gone-user",
          },
        ],
        grantChanges: [
          { containerId: "a", nextAccess: "write", previousAccess: null },
          { containerId: "b", nextAccess: "write", previousAccess: "read" },
          { containerId: "c", nextAccess: null, previousAccess: "read" },
        ],
      }),
    ],
  });

  expect(describeEntry(entry)).toEqual([
    "Support: Alice added",
    "Support: Ada added as admin",
    "Support: other-user made member",
    "Support: gone-user removed",
    "Support: folder shared (Write)",
    "Support: folder access Read → Write",
    "Support: folder access removed",
  ]);
});

test("creating or deleting a group is one change, whoever it held", () => {
  const entry = organizationEntry(2, {
    groupChanges: [
      groupChange({ changeType: "created" }),
      groupChange({
        changes: null,
        changeType: "deleted",
        grantChanges: null,
        groupId: "unnamed-group",
      }),
    ],
  });

  expect(describeEntry(entry)).toEqual([
    "Group created: Support",
    "Group deleted: unnamed-group",
  ]);
});

test("the Members group is named though the group list leaves it out", () => {
  const entry = organizationEntry(2, {
    groupChanges: [
      groupChange({ changeType: "created", groupId: "members-group" }),
    ],
  });

  expect(describeEntry(entry)).toEqual(["Group created: Members"]);
});

test("a group's key rotation is named only when nothing else is", () => {
  const rotated = { keyEpoch: 2, previousKeyEpoch: 1 };

  expect(
    describeEntry(
      organizationEntry(2, { groupChanges: [groupChange(rotated)] }),
    ),
  ).toEqual(["Support: Alice added"]);
  expect(
    describeEntry(
      organizationEntry(2, {
        groupChanges: [groupChange({ ...rotated, changes: [] })],
      }),
    ),
  ).toEqual(["Support: Key rotated"]);
  expect(
    describeEntry(
      organizationEntry(2, { groupChanges: [groupChange({ changes: [] })] }),
    ),
  ).toEqual(["Group updated: Support"]);
});

test("a version with no change to name still says what it is", () => {
  expect(describeEntry(organizationEntry(2, { groupChanges: [] }))).toEqual([
    POLICY_HISTORY_LABELS.policyUpdated,
  ]);
  expect(describeEntry(organizationEntry(2, { groupChanges: null }))).toEqual([
    POLICY_HISTORY_LABELS.groupDetailsUnavailable,
  ]);
  expect(describeEntry(groupEntry(2), 1)).toEqual([
    POLICY_HISTORY_LABELS.noMembershipChanges,
  ]);
  expect(describeEntry(groupEntry(2, { keyEpoch: 2 }), 1)).toEqual([
    POLICY_HISTORY_LABELS.keyRotated,
  ]);
});

test("membership changes a group already shows are left out, others stay", () => {
  const promoted = { ...ALICE_ADDED, nextRole: "admin" as const };

  expect(
    getPolicyMembershipChanges(
      organizationEntry(2, { changes: [ALICE_ADDED, promoted] }),
    ),
  ).toEqual([promoted]);
  expect(
    getPolicyMembershipChanges(groupEntry(2, { changes: [ALICE_ADDED] })),
  ).toEqual([ALICE_ADDED]);
});

test("missing group details beside membership changes stay separate from the change count", () => {
  const single = describePolicyChanges(
    {
      entry: organizationEntry(3, {
        changes: [ALICE_ADDED],
        groupChanges: null,
      }),
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(single).toEqual({
    changes: ["Alice added"],
    notice: POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
    title: `Alice added\n${POLICY_HISTORY_LABELS.groupDetailsUnavailable}`,
  });

  const multiple = describePolicyChanges(
    {
      entry: organizationEntry(3, {
        changes: [ALICE_ADDED, ADA_REMOVED],
        groupChanges: null,
      }),
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(multiple).toEqual({
    changes: ["Alice added", "Ada removed"],
    notice: POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
    title: `Alice added\nAda removed\n${POLICY_HISTORY_LABELS.groupDetailsUnavailable}`,
  });

  const unnamed = describePolicyChanges(
    {
      entry: organizationEntry(3, { changes: [], groupChanges: null }),
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(unnamed).toEqual({
    changes: [POLICY_HISTORY_LABELS.groupDetailsUnavailable],
    notice: null,
    title: POLICY_HISTORY_LABELS.groupDetailsUnavailable,
  });
});

test("a version knows the epoch before it only from its direct predecessor", () => {
  const rows = getPolicyHistoryRows([
    groupEntry(5, { keyEpoch: 3 }),
    groupEntry(4, { keyEpoch: 2 }),
    groupEntry(2),
  ]);

  expect(rows.map((row) => row.previousKeyEpoch)).toEqual([2, null, null]);
});

test("hydration status distinguishes loading, settled unavailable, and offline details", () => {
  const loadingDirectories = describePolicyChanges(
    {
      entry: organizationEntry(3, {
        changes: [ALICE_ADDED],
        groupChanges: null,
      }),
      hydrationStatus: "loading",
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(loadingDirectories).toEqual({
    changes: ["Alice added"],
    notice: POLICY_HISTORY_LABELS.groupDetailsLoadingNotice,
    title: `Alice added\n${POLICY_HISTORY_LABELS.groupDetailsLoadingBody}`,
  });

  const loadingUnnamed = describePolicyChanges(
    {
      entry: organizationEntry(3, { changes: [], groupChanges: null }),
      hydrationStatus: "loading",
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(loadingUnnamed).toEqual({
    changes: [POLICY_HISTORY_LABELS.groupDetailsLoadingBody],
    notice: null,
    title: POLICY_HISTORY_LABELS.groupDetailsLoadingBody,
  });

  const pendingEntry = organizationEntry(3, {
    groupChanges: [
      groupChange({
        changes: null,
        grantChanges: null,
        groupDetailsStatus: "pending",
      }),
    ],
  });
  for (const [hydrationStatus, notice, detail] of [
    [
      "loading",
      POLICY_HISTORY_LABELS.groupDetailsLoadingNotice,
      POLICY_HISTORY_LABELS.groupDetailsLoadingBody,
    ],
    [
      "unavailable",
      POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
      POLICY_HISTORY_LABELS.groupDetailsUnavailable,
    ],
    [
      "offline",
      POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
      POLICY_HISTORY_LABELS.groupDetailsOffline,
    ],
  ] as const) {
    expect(
      describePolicyChanges(
        { entry: pendingEntry, hydrationStatus, previousKeyEpoch: null },
        NAMES,
      ),
    ).toEqual({
      changes: ["Group updated: Support"],
      notice,
      title: `Group updated: Support\n${detail}`,
    });
  }

  // Pure hydration state machine transitions.
  expect(
    transitionPolicyHistoryHydration("unavailable", {
      online: true,
      type: "refresh_started",
    }),
  ).toBe("loading");
  expect(
    transitionPolicyHistoryHydration("loading", {
      complete: false,
      online: true,
      type: "refresh_settled",
    }),
  ).toBe("unavailable");
  expect(
    transitionPolicyHistoryHydration("unavailable", {
      complete: true,
      online: true,
      type: "page_updated",
    }),
  ).toBe("ready");
  expect(
    transitionPolicyHistoryHydration("loading", {
      online: false,
      type: "connectivity_changed",
    }),
  ).toBe("offline");
});

test("mergeOrganizationPolicyHistoryPage preserves details across 503 fallback and allows subsequent local repaints", () => {
  const older = organizationEntry(1);
  const v2 = organizationEntry(2);
  const v3 = organizationEntry(3);
  const settledPrevious = {
    ...organizationHistory(v2, older),
    nextBeforeVersion: null,
  };
  // Local incomplete snapshot for the exact same head must not regress a
  // settled remote page (e.g. one holding an "unavailable" deleted group).
  const regressiveLocal = {
    ...organizationHistory(v2),
    isComplete: false,
    nextBeforeVersion: 2,
  };
  expect(
    mergeOrganizationPolicyHistoryPage(
      settledPrevious,
      regressiveLocal,
      "local",
    ),
  ).toBe(settledPrevious);

  // A newer incoming newest page preserves contiguous older paginated entries.
  const incomingNewer = {
    ...organizationHistory(v3, v2),
    nextBeforeVersion: 2,
  };
  expect(
    mergeOrganizationPolicyHistoryPage(
      settledPrevious,
      incomingNewer,
      "remote",
    ),
  ).toEqual({
    ...incomingNewer,
    entries: [v3, v2, older],
    nextBeforeVersion: null,
  });

  // Transient 503 remote fallback (omits `isComplete`, has `groupChanges: null`)
  // lets purely unhydrated `pending` shells settle to `null` ("Group details
  // unavailable"), preserves entries that already have resolved group details,
  // and still lets later local progressive repaints upgrade every entry.
  const partialLocal = {
    ...organizationHistory(
      organizationEntry(3, {
        groupChanges: [
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
          }),
        ],
      }),
      organizationEntry(2, {
        groupChanges: [
          groupChange({ groupDetailsStatus: "ready" }),
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
            groupId: "group-2",
          }),
        ],
      }),
    ),
    isComplete: false,
  };
  const remoteFallback = organizationHistory(
    organizationEntry(3, { groupChanges: null }),
    organizationEntry(2, { groupChanges: null }),
  );
  const afterFallback = mergeOrganizationPolicyHistoryPage(
    partialLocal,
    remoteFallback,
    "remote",
  );
  expect(afterFallback.isComplete).toBeUndefined();
  expect(afterFallback.entries[0]?.groupChanges).toBeNull();
  expect(afterFallback.entries[1]?.groupChanges).toEqual(
    partialLocal.entries[1]?.groupChanges,
  );
  const firstAfterFallback = afterFallback.entries[0];
  expect(firstAfterFallback).toBeDefined();
  if (firstAfterFallback) {
    expect(describeEntry(firstAfterFallback)).toEqual([
      POLICY_HISTORY_LABELS.groupDetailsUnavailable,
    ]);
  }

  // A bare cold remote fallback (no prior local groupChanges) also shows
  // "Group details unavailable" rather than "Loading..." and still accepts a
  // later progressive local repaint.
  const coldFallback = mergeOrganizationPolicyHistoryPage(
    null,
    remoteFallback,
    "remote",
  );
  const firstCold = coldFallback.entries[0];
  expect(firstCold).toBeDefined();
  if (firstCold) {
    expect(describeEntry(firstCold)).toEqual([
      POLICY_HISTORY_LABELS.groupDetailsUnavailable,
    ]);
  }
  expect(
    mergeOrganizationPolicyHistoryPage(coldFallback, partialLocal, "local"),
  ).toEqual(partialLocal);

  const upgradedLocal = {
    ...organizationHistory(
      organizationEntry(3, {
        groupChanges: [groupChange({ groupDetailsStatus: "ready" })],
      }),
      organizationEntry(2, {
        groupChanges: [
          groupChange({ groupDetailsStatus: "ready" }),
          groupChange({
            groupDetailsStatus: "ready",
            groupId: "group-2",
          }),
        ],
      }),
    ),
    isComplete: true,
  };
  expect(
    mergeOrganizationPolicyHistoryPage(afterFallback, upgradedLocal, "local"),
  ).toEqual(upgradedLocal);
});
