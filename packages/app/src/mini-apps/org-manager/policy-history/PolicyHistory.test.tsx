import { afterEach, expect, test } from "bun:test";
import { cleanup, render, within } from "@testing-library/react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../test/helpers/compactTableFold";
import {
  leavePolicyVersion,
  RoutedPolicyHistorySection,
} from "../../../../test/helpers/org-manager/policyHistoryRoute";
import {
  getPolicyVersionDetail,
  getPolicyVersionRow,
  getPolicyVersionValues,
  listPolicyVersions,
  openPolicyVersion,
} from "../../../../test/helpers/org-manager/policyHistoryTable";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  ADA_REMOVED,
  ALICE_ADDED,
  groupChange,
  NAMES,
  organizationEntry,
  organizationHistory,
} from "./policyHistory.testFixtures";
import { POLICY_HISTORY_LABELS } from "./policyHistoryLabels";

type SectionProps = Parameters<typeof RoutedPolicyHistorySection>[0];

afterEach(cleanup);

function section(overrides: Partial<SectionProps> = {}) {
  return (
    <RoutedPolicyHistorySection {...NAMES} history={null} {...overrides} />
  );
}

test("history that has not been fetched yet reads as loading", () => {
  // Policy history arrives on its own refresh, after the section first paints.
  // Without a pending signal every visit flashed "unavailable" first.
  const view = render(section({ pending: true }));

  expect(view.getByText(ORG_MANAGER_LABELS.loadingPolicyHistory)).toBeTruthy();
  expect(
    view.queryByText(ORG_MANAGER_LABELS.policyHistoryUnavailable),
  ).toBeNull();
});

test("a settled absent history reports itself as unavailable", () => {
  const view = render(section());

  expect(
    view.getByText(ORG_MANAGER_LABELS.policyHistoryUnavailable),
  ).toBeTruthy();
});

test("a settled empty history is not an unavailable one", () => {
  const view = render(section({ history: organizationHistory() }));

  expect(view.getByText(ORG_MANAGER_LABELS.noPolicyHistory)).toBeTruthy();
});

test("a row names the first change and counts the rest, which its detail lists", () => {
  const view = render(
    section({
      history: organizationHistory(
        organizationEntry(3, {
          groupChanges: [
            groupChange(),
            groupChange({
              changes: [],
              grantChanges: [
                {
                  containerId: "shared-folder",
                  nextAccess: "write",
                  previousAccess: null,
                },
              ],
              groupId: "other-group",
              keyEpoch: 2,
            }),
          ],
        }),
        organizationEntry(2),
      ),
    }),
  );
  const row = within(getPolicyVersionRow(view.container, 3));

  expect(listPolicyVersions(view.container)).toEqual([3, 2]);
  expect(row.getByText("Support: Alice added")).toBeTruthy();
  expect(row.getByText("+1 more")).toBeTruthy();
  expect(row.getByText("Ada").getAttribute("title")).toBe("admin-user");
  expect(
    within(getPolicyVersionRow(view.container, 2)).queryByText(/more$/u),
  ).toBeNull();

  const detail = openPolicyVersion(view.container, 3);
  expect(within(detail).getByText("Group updated: Support")).toBeTruthy();
  expect(within(detail).getByText("Group updated: other-group")).toBeTruthy();
  expect(getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
  ]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.folderAccess),
  ).toEqual(["None → Writeshared-folder"]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.keyRotated),
  ).toEqual(["1 → 2"]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.signedBy),
  ).toEqual(["Ada (admin-user)"]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.stateHash),
  ).toEqual(["state-3"]);

  leavePolicyVersion(view.container);
  expect(view.queryByRole("region")).toBeNull();
  expect(listPolicyVersions(view.container)).toEqual([3, 2]);
});

test("a detail reports missing group evidence beside the changes it has", () => {
  const view = render(
    section({
      history: organizationHistory(
        organizationEntry(3, { changes: [ALICE_ADDED], groupChanges: null }),
        organizationEntry(2, {
          groupChanges: [
            groupChange({
              changes: null,
              changeType: "deleted",
              grantChanges: null,
              groupId: "deleted-group",
            }),
            groupChange(),
          ],
        }),
      ),
    }),
  );

  const unread = openPolicyVersion(view.container, 3);
  expect(
    within(unread).getByText(POLICY_HISTORY_LABELS.groupDetailsUnavailable),
  ).toBeTruthy();
  expect(
    getPolicyVersionValues(unread, POLICY_HISTORY_LABELS.added),
  ).toHaveLength(1);
  leavePolicyVersion(view.container);

  const deleted = openPolicyVersion(view.container, 2);
  expect(
    within(deleted).getAllByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toHaveLength(1);
  expect(
    getPolicyVersionValues(deleted, POLICY_HISTORY_LABELS.added),
  ).toHaveLength(1);
});

test("a phone folds the signer and date under the change, and keeps the count", () => {
  const restoreLayout = mockPhoneRoutedLayout();
  try {
    const view = render(
      section({
        history: organizationHistory(
          organizationEntry(2, {
            groupChanges: [
              groupChange(),
              groupChange({ changeType: "created", groupId: "new-group" }),
            ],
          }),
        ),
      }),
    );

    expect(view.getByText("Support: Alice added")).toBeTruthy();
    expect(view.getByText("+1 more")).toBeTruthy();
    expect(getFoldedSecondaryTexts(view.getByRole("table"))).toEqual([
      ["Signed by: Ada", "Date: Sep 24, 2026"],
    ]);
  } finally {
    cleanup();
    restoreLayout();
  }
});

test("a row with membership changes and missing group details shows the notice without counting it", () => {
  const view = render(
    section({
      history: organizationHistory(
        organizationEntry(3, { changes: [ALICE_ADDED], groupChanges: null }),
        organizationEntry(2, {
          changes: [ALICE_ADDED, ADA_REMOVED],
          groupChanges: null,
        }),
        organizationEntry(1, { changes: [], groupChanges: null }),
      ),
    }),
  );

  const singleRow = getPolicyVersionRow(view.container, 3);
  expect(within(singleRow).getByText("Alice added")).toBeTruthy();
  const singleNotice = within(singleRow).getByText(
    POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
  );
  expect(singleNotice.classList.contains("mini-app-table-text--truncate")).toBe(
    false,
  );
  expect(singleNotice.closest(".org-manager-policy-summary")).toBeNull();
  expect(within(singleRow).queryByText(/more$/u)).toBeNull();
  expect(
    singleRow
      .querySelector(".org-manager-policy-summary-stack")
      ?.getAttribute("title"),
  ).toBe(`Alice added\n${POLICY_HISTORY_LABELS.groupDetailsUnavailable}`);

  const multiRow = getPolicyVersionRow(view.container, 2);
  expect(within(multiRow).getByText("Alice added")).toBeTruthy();
  expect(within(multiRow).getByText("+1 more")).toBeTruthy();
  const multiNotice = within(multiRow).getByText(
    POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
  );
  expect(multiNotice.classList.contains("mini-app-table-text--truncate")).toBe(
    false,
  );
  expect(multiNotice.closest(".org-manager-policy-summary")).toBeNull();

  const unnamedRow = getPolicyVersionRow(view.container, 1);
  expect(
    within(unnamedRow).getByText(POLICY_HISTORY_LABELS.groupDetailsUnavailable),
  ).toBeTruthy();
  expect(
    within(unnamedRow).queryByText(
      POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
    ),
  ).toBeNull();
  expect(within(unnamedRow).queryByText(/more$/u)).toBeNull();
});

test("a folded phone row still shows missing group details beside membership changes", () => {
  const restoreLayout = mockPhoneRoutedLayout();
  try {
    const view = render(
      section({
        history: organizationHistory(
          organizationEntry(3, { changes: [ALICE_ADDED], groupChanges: null }),
          organizationEntry(2, {
            changes: [ALICE_ADDED, ADA_REMOVED],
            groupChanges: null,
          }),
        ),
      }),
    );

    const rows = Array.from(
      view.container.querySelectorAll<HTMLElement>(
        ".org-manager-policy-history-row",
      ),
    );
    expect(rows).toHaveLength(2);
    const [singleRow, multiRow] = rows;
    if (!singleRow || !multiRow) {
      throw new Error("Expected two folded policy history rows.");
    }

    expect(within(singleRow).getByText("Alice added")).toBeTruthy();
    const singleNotice = within(singleRow).getByText(
      POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
    );
    expect(
      singleNotice.classList.contains("mini-app-table-text--truncate"),
    ).toBe(false);
    expect(singleNotice.closest(".org-manager-policy-summary")).toBeNull();
    expect(within(singleRow).queryByText(/more$/u)).toBeNull();

    expect(within(multiRow).getByText("Alice added")).toBeTruthy();
    expect(within(multiRow).getByText("+1 more")).toBeTruthy();
    const multiNotice = within(multiRow).getByText(
      POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice,
    );
    expect(
      multiNotice.classList.contains("mini-app-table-text--truncate"),
    ).toBe(false);
    expect(multiNotice.closest(".org-manager-policy-summary")).toBeNull();

    expect(getFoldedSecondaryTexts(view.getByRole("table"))).toEqual([
      ["Signed by: Ada", "Date: Sep 24, 2026"],
      ["Signed by: Ada", "Date: Sep 24, 2026"],
    ]);
  } finally {
    cleanup();
    restoreLayout();
  }
});

test("a detail lists changed roles with old and new roles, and removed members", () => {
  const view = render(
    section({
      history: organizationHistory(
        organizationEntry(2, {
          changes: [
            {
              changeType: "role_changed",
              nextRole: "admin",
              previousRole: "member",
              userId: "member-user",
            },
            ADA_REMOVED,
            {
              changeType: "removed",
              nextRole: null,
              previousRole: null,
              userId: "gone-user",
            },
          ],
          groupChanges: [],
        }),
      ),
    }),
  );

  const detail = openPolicyVersion(view.container, 2);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.roleChanged),
  ).toEqual(["Alice (member-user), member → admin"]);
  expect(getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.removed)).toEqual(
    ["Ada (admin-user), member", "gone-user"],
  );
});

test("a detail header shows an epoch transition only when its direct predecessor had another epoch", () => {
  const view = render(
    section({
      history: organizationHistory(
        organizationEntry(5, { keyEpoch: 3 }),
        organizationEntry(4, { keyEpoch: 2 }),
        organizationEntry(3, { keyEpoch: 2 }),
        organizationEntry(1, { keyEpoch: 1 }),
      ),
    }),
  );

  for (const [version, expected] of [
    [5, "2 → 3"],
    [4, "2"],
    [3, "2"],
    [1, "1"],
  ] as const) {
    const detail = openPolicyVersion(view.container, version);
    expect(
      getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.keyEpoch),
    ).toEqual([expected]);
    leavePolicyVersion(view.container);
  }
});

test("pending group details render loading copy and update an open detail live on hydration", () => {
  const deletedGroup = groupChange({
    changes: null,
    changeType: "deleted",
    grantChanges: null,
    groupDetailsStatus: "unavailable",
    groupId: "gone-group",
  });
  const pendingHistory = {
    ...organizationHistory(
      organizationEntry(2, {
        groupChanges: [
          groupChange({
            changes: null,
            grantChanges: null,
            groupDetailsStatus: "pending",
          }),
          deletedGroup,
        ],
      }),
    ),
    isComplete: false,
  };
  const view = render(
    section({ history: pendingHistory, hydrationStatus: "loading" }),
  );
  const row = within(getPolicyVersionRow(view.container, 2));
  expect(
    row.getByText(POLICY_HISTORY_LABELS.groupDetailsLoadingNotice),
  ).toBeTruthy();

  const detail = openPolicyVersion(view.container, 2);
  expect(
    within(detail).getByText(POLICY_HISTORY_LABELS.groupDetailsLoading),
  ).toBeTruthy();
  expect(
    within(detail).getByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toBeTruthy();

  for (const [hydrationStatus, label] of [
    ["unavailable", POLICY_HISTORY_LABELS.groupDetailsUnavailable],
    ["offline", POLICY_HISTORY_LABELS.groupDetailsOffline],
  ] as const) {
    view.rerender(section({ history: pendingHistory, hydrationStatus }));
    expect(
      within(getPolicyVersionDetail(view.container, 2)).getByText(label),
    ).toBeTruthy();
  }

  const readyHistory = {
    ...organizationHistory(
      organizationEntry(2, {
        groupChanges: [
          groupChange({ groupDetailsStatus: "ready" }),
          deletedGroup,
        ],
      }),
    ),
    isComplete: true,
  };
  view.rerender(section({ history: readyHistory, hydrationStatus: "ready" }));

  const updatedDetail = getPolicyVersionDetail(view.container, 2);
  expect(
    within(updatedDetail).queryByText(
      POLICY_HISTORY_LABELS.groupDetailsLoading,
    ),
  ).toBeNull();
  expect(
    getPolicyVersionValues(updatedDetail, POLICY_HISTORY_LABELS.added),
  ).toEqual(["Alice (member-user), member"]);
  expect(
    within(updatedDetail).getByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toBeTruthy();
});
