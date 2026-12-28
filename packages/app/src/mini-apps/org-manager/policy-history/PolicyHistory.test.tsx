import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../test/helpers/compactTableFold";
import {
  getPolicyVersionDialog,
  getPolicyVersionRow,
  listPolicyVersions,
} from "../../../../test/helpers/org-manager/policyHistoryTable";
import { ORG_MANAGER_LABELS } from "../labels";
import { PolicyHistorySection } from "./PolicyHistory";
import {
  ADA_REMOVED,
  ALICE_ADDED,
  groupChange,
  NAMES,
  organizationEntry,
  organizationHistory,
} from "./policyHistory.testFixtures";
import { POLICY_HISTORY_LABELS } from "./policyHistoryLabels";

type SectionProps = Parameters<typeof PolicyHistorySection>[0];

afterEach(cleanup);

function section(overrides: Partial<SectionProps> = {}) {
  return <PolicyHistorySection {...NAMES} history={null} {...overrides} />;
}

function openVersion(
  view: ReturnType<typeof render>,
  version: number,
): HTMLElement {
  fireEvent.click(getPolicyVersionRow(view.container, version));
  return getPolicyVersionDialog(view.container, version);
}

/** The detail's `label` values, in order. */
function detailValues(dialog: HTMLElement, label: string): string[] {
  return within(dialog)
    .queryAllByText(label, { selector: "dt" })
    .map((term) => term.nextElementSibling?.textContent ?? "");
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

  const dialog = openVersion(view, 3);
  expect(within(dialog).getByText("Group updated: Support")).toBeTruthy();
  expect(within(dialog).getByText("Group updated: other-group")).toBeTruthy();
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.folderAccess)).toEqual([
    "None → Writeshared-folder",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.keyRotated)).toEqual([
    "1 → 2",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.signedBy)).toEqual([
    "Ada (admin-user)",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.stateHash)).toEqual([
    "state-3",
  ]);

  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(view.queryByRole("dialog")).toBeNull();
});

test("a version opens from the keyboard, and closing it returns to its row", () => {
  const view = render(
    section({
      history: organizationHistory(organizationEntry(2), organizationEntry(1)),
    }),
  );
  const row = getPolicyVersionRow(view.container, 2);
  act(() => row.focus());
  fireEvent.keyDown(row, { key: "Enter" });
  expect(getPolicyVersionDialog(view.container, 2)).toBeTruthy();

  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(view.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(row);
});

test("an open version follows names that arrive late", () => {
  const history = organizationHistory(organizationEntry(2));
  const view = render(
    section({ history, profileDisplayNamesByUserId: new Map() }),
  );
  expect(view.getByText("Support: member-user added")).toBeTruthy();
  const dialog = openVersion(view, 2);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.added)).toEqual([
    "member-user, member",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.signedBy)).toEqual([
    "admin-user",
  ]);

  view.rerender(section({ history }));
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.signedBy)).toEqual([
    "Ada (admin-user)",
  ]);
});

test("a refresh that drops the open version closes it for good", () => {
  const both = organizationHistory(organizationEntry(2), organizationEntry(1));
  const view = render(section({ history: both }));
  openVersion(view, 1);

  view.rerender(
    section({ history: organizationHistory(organizationEntry(2)) }),
  );
  expect(view.queryByRole("dialog")).toBeNull();

  view.rerender(section({ history: both }));
  expect(view.queryByRole("dialog")).toBeNull();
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

  const unread = openVersion(view, 3);
  expect(
    within(unread).getByText(POLICY_HISTORY_LABELS.groupDetailsUnavailable),
  ).toBeTruthy();
  expect(detailValues(unread, POLICY_HISTORY_LABELS.added)).toHaveLength(1);
  fireEvent.click(within(unread).getByRole("button", { name: "Close" }));

  const deleted = openVersion(view, 2);
  expect(
    within(deleted).getAllByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toHaveLength(1);
  expect(detailValues(deleted, POLICY_HISTORY_LABELS.added)).toHaveLength(1);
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

  const dialog = openVersion(view, 2);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.roleChanged)).toEqual([
    "Alice (member-user), member → admin",
  ]);
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.removed)).toEqual([
    "Ada (admin-user), member",
    "gone-user",
  ]);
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
    const dialog = openVersion(view, version);
    expect(detailValues(dialog, POLICY_HISTORY_LABELS.keyEpoch)).toEqual([
      expected,
    ]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  }
});

test("pending group details render loading copy and update an open detail modal live on hydration", () => {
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

  const dialog = openVersion(view, 2);
  expect(
    within(dialog).getByText(POLICY_HISTORY_LABELS.groupDetailsLoading),
  ).toBeTruthy();
  expect(
    within(dialog).getByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toBeTruthy();

  for (const [hydrationStatus, label] of [
    ["unavailable", POLICY_HISTORY_LABELS.groupDetailsUnavailable],
    ["offline", POLICY_HISTORY_LABELS.groupDetailsOffline],
  ] as const) {
    view.rerender(section({ history: pendingHistory, hydrationStatus }));
    expect(
      within(getPolicyVersionDialog(view.container, 2)).getByText(label),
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

  const updatedDialog = getPolicyVersionDialog(view.container, 2);
  expect(
    within(updatedDialog).queryByText(
      POLICY_HISTORY_LABELS.groupDetailsLoading,
    ),
  ).toBeNull();
  expect(detailValues(updatedDialog, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
  ]);
  expect(
    within(updatedDialog).getByText(POLICY_HISTORY_LABELS.groupDetailsGone),
  ).toBeTruthy();
});
