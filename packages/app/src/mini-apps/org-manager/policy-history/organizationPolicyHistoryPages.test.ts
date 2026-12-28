import { expect, test } from "bun:test";
import { mergeOrganizationPolicyHistoryPage } from "./organizationPolicyHistoryPages";
import {
  groupChange,
  NAMES,
  organizationEntry,
  organizationHistory,
} from "./policyHistory.testFixtures";
import { describePolicyChanges } from "./policyHistoryEntries";
import { POLICY_HISTORY_LABELS } from "./policyHistoryLabels";

test("mergeOrganizationPolicyHistoryPage preserves details across local repaints and 503 fallbacks", () => {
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
    expect(
      describePolicyChanges(
        { entry: firstAfterFallback, previousKeyEpoch: null },
        NAMES,
      ).changes,
    ).toEqual([POLICY_HISTORY_LABELS.groupDetailsUnavailable]);
  }

  // A bare cold remote fallback (no prior local groupChanges) also shows
  // "Group details unavailable" and still accepts a later local repaint.
  const coldFallback = mergeOrganizationPolicyHistoryPage(
    null,
    remoteFallback,
    "remote",
  );
  const firstCold = coldFallback.entries[0];
  expect(firstCold).toBeDefined();
  if (firstCold) {
    expect(
      describePolicyChanges({ entry: firstCold, previousKeyEpoch: null }, NAMES)
        .changes,
    ).toEqual([POLICY_HISTORY_LABELS.groupDetailsUnavailable]);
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

test("mergeOrganizationPolicyHistoryPage preserves resolved details across +1 local repaints and 503 fallbacks", () => {
  const v2Resolved = organizationEntry(2, {
    groupChanges: [
      groupChange({ groupDetailsStatus: "ready" }),
      groupChange({
        changes: null,
        changeType: "deleted",
        grantChanges: null,
        groupDetailsStatus: "unavailable",
        groupId: "gone-group",
      }),
    ],
  });
  const settledV2 = { ...organizationHistory(v2Resolved), isComplete: true };
  const localV3NullGroups = {
    ...organizationHistory(
      organizationEntry(3, { groupChanges: null }),
      organizationEntry(2, { groupChanges: null }),
    ),
    isComplete: false,
  };
  const afterLocalV3 = mergeOrganizationPolicyHistoryPage(
    settledV2,
    localV3NullGroups,
    "local",
  );
  expect(afterLocalV3.entries[0]?.groupChanges).toBeNull();
  expect(afterLocalV3.entries[1]?.groupChanges).toEqual(
    v2Resolved.groupChanges,
  );

  // Subsequent local repaint once directories arrive reports deleted/withheld
  // groups as `"pending"`; per-group merge retains `"unavailable"` on v2.
  const localV3PendingDeleted = {
    ...organizationHistory(
      organizationEntry(3, {
        groupChanges: [
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
            groupId: "group-3",
          }),
        ],
      }),
      organizationEntry(2, {
        groupChanges: [
          groupChange({ groupDetailsStatus: "ready" }),
          groupChange({
            changes: null,
            changeType: "deleted",
            grantChanges: null,
            groupDetailsStatus: "pending",
            groupId: "gone-group",
          }),
        ],
      }),
    ),
    isComplete: false,
  };
  const afterLocalDirs = mergeOrganizationPolicyHistoryPage(
    afterLocalV3,
    localV3PendingDeleted,
    "local",
  );
  expect(afterLocalDirs.entries[1]?.groupChanges).toEqual(
    v2Resolved.groupChanges,
  );

  // Following remote 503 fallback settles v3 to null while keeping v2 intact.
  const afterV3Fallback = mergeOrganizationPolicyHistoryPage(
    afterLocalDirs,
    organizationHistory(
      organizationEntry(3, { groupChanges: null }),
      organizationEntry(2, { groupChanges: null }),
    ),
    "remote",
  );
  expect(afterV3Fallback.entries[0]?.groupChanges).toBeNull();
  expect(afterV3Fallback.entries[1]?.groupChanges).toEqual(
    v2Resolved.groupChanges,
  );
});
