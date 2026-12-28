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

test("incomplete snapshots distinguish loading group details from unavailable details", () => {
  const loadingDirectories = describePolicyChanges(
    {
      entry: organizationEntry(3, {
        changes: [ALICE_ADDED],
        groupChanges: null,
      }),
      isComplete: false,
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
      isComplete: false,
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(loadingUnnamed).toEqual({
    changes: [POLICY_HISTORY_LABELS.groupDetailsLoadingBody],
    notice: null,
    title: POLICY_HISTORY_LABELS.groupDetailsLoadingBody,
  });

  const pendingGroup = describePolicyChanges(
    {
      entry: organizationEntry(3, {
        groupChanges: [
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
          }),
        ],
      }),
      isComplete: false,
      previousKeyEpoch: null,
    },
    NAMES,
  );
  expect(pendingGroup).toEqual({
    changes: ["Group updated: Support"],
    notice: POLICY_HISTORY_LABELS.groupDetailsLoadingNotice,
    title: `Group updated: Support\n${POLICY_HISTORY_LABELS.groupDetailsLoadingBody}`,
  });
});

test("mergeOrganizationPolicyHistoryPage preserves older pages and avoids regressing settled snapshots", () => {
  const older = organizationEntry(1);
  const v2 = organizationEntry(2);
  const v3 = organizationEntry(3);
  const previous = {
    ...organizationHistory(v2, older),
    isComplete: true,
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
    mergeOrganizationPolicyHistoryPage(previous, regressiveLocal, "local"),
  ).toBe(previous);

  // A newer incoming newest page preserves contiguous older paginated entries.
  const incomingNewer = {
    ...organizationHistory(v3, v2),
    isComplete: true,
    nextBeforeVersion: 2,
  };
  expect(
    mergeOrganizationPolicyHistoryPage(previous, incomingNewer, "remote"),
  ).toEqual({
    ...incomingNewer,
    entries: [v3, v2, older],
    nextBeforeVersion: null,
  });
});
