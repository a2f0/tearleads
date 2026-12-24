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
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.signedBy)).toEqual(["Ada"]);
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

  view.rerender(section({ history }));
  expect(detailValues(dialog, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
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
