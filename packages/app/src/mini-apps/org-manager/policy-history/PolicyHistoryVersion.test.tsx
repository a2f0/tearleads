import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { mockClipboardWrites } from "../../../../test/helpers/identityLinkResolverTestKit";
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

test("a version opens in the list's place, not in a dialog over the window", () => {
  const view = render(
    section({
      history: {
        ...organizationHistory(organizationEntry(2)),
        nextBeforeVersion: 2,
      },
      loadMore: async () => undefined,
    }),
  );
  openPolicyVersion(view.container, 2);

  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.queryByRole("table")).toBeNull();
  expect(
    view.queryByRole("button", {
      name: ORG_MANAGER_LABELS.loadOlderPolicyHistory,
    }),
  ).toBeNull();
});

// The shared icon button carries the touch size; a bare glyph beside the value
// is too small to press on a tablet.
test("a version's ids copy from full-size buttons", async () => {
  const clipboard = mockClipboardWrites();
  try {
    const containerId = "5b0c1e2a-7d4f-4c8e-9a31-6f2d8e4b7c90";
    const view = render(
      section({
        history: organizationHistory(
          organizationEntry(2, {
            groupChanges: [
              groupChange({
                changes: [],
                grantChanges: [
                  { containerId, nextAccess: "write", previousAccess: null },
                ],
              }),
            ],
          }),
        ),
      }),
    );
    const buttons = within(openPolicyVersion(view.container, 2)).getAllByRole(
      "button",
    );
    for (const button of buttons) {
      expect(button.classList.contains("mini-app-icon-button")).toBe(true);
      await act(async () => {
        fireEvent.click(button);
      });
    }

    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Copy folder ID",
      "Copy User ID",
      "Copy Signing key",
      "Copy State hash",
    ]);
    expect(clipboard.writes).toEqual([
      containerId,
      "admin-user",
      "admin-signing-key",
      "state-2",
    ]);
  } finally {
    clipboard.restore();
  }
});

test("focus follows a version opened from the keyboard, and returns to its row", () => {
  const view = render(
    section({
      history: organizationHistory(organizationEntry(2), organizationEntry(1)),
    }),
  );
  const row = getPolicyVersionRow(view.container, 1);
  act(() => row.focus());
  fireEvent.keyDown(row, { key: "Enter" });
  const detail = getPolicyVersionDetail(view.container, 1);
  expect(document.activeElement).toBe(
    within(detail).getByRole("heading", { level: 2 }),
  );

  leavePolicyVersion(view.container);
  expect(document.activeElement).toBe(getPolicyVersionRow(view.container, 1));
});

test("a linked version opens without taking focus", () => {
  const view = render(
    section({
      history: organizationHistory(organizationEntry(2), organizationEntry(1)),
      initialStateHash: "state-1",
    }),
  );

  expect(getPolicyVersionDetail(view.container, 1)).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
});

test("a linked version waits for the history, then says when it is on an older page", () => {
  const newest = {
    ...organizationHistory(organizationEntry(2)),
    nextBeforeVersion: 2,
  };
  const linked = {
    history: newest,
    initialStateHash: "state-1",
    loadMore: async () => undefined,
  };
  const view = render(section({ ...linked, pending: true }));
  expect(view.getByText(ORG_MANAGER_LABELS.loadingPolicyHistory)).toBeTruthy();

  view.rerender(section(linked));
  expect(view.getByText(POLICY_HISTORY_LABELS.versionNotLoaded)).toBeTruthy();
  expect(
    view.getByRole("button", {
      name: ORG_MANAGER_LABELS.loadOlderPolicyHistory,
    }),
  ).toBeTruthy();

  view.rerender(
    section({
      ...linked,
      history: organizationHistory(organizationEntry(2), organizationEntry(1)),
    }),
  );
  expect(getPolicyVersionDetail(view.container, 1)).toBeTruthy();
});

test("an open version follows names that arrive late", () => {
  const history = organizationHistory(organizationEntry(2));
  const view = render(
    section({ history, profileDisplayNamesByUserId: new Map() }),
  );
  expect(view.getByText("Support: member-user added")).toBeTruthy();
  const detail = openPolicyVersion(view.container, 2);
  expect(getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.added)).toEqual([
    "member-user, member",
  ]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.signedBy),
  ).toEqual(["admin-user"]);

  view.rerender(section({ history }));
  expect(getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.added)).toEqual([
    "Alice (member-user), member",
  ]);
  expect(
    getPolicyVersionValues(detail, POLICY_HISTORY_LABELS.signedBy),
  ).toEqual(["Ada (admin-user)"]);
});

test("a refresh that drops the open version never shows another in its place", () => {
  const both = organizationHistory(organizationEntry(2), organizationEntry(1));
  const view = render(section({ history: both }));
  openPolicyVersion(view.container, 1);

  view.rerender(
    section({ history: organizationHistory(organizationEntry(2)) }),
  );
  expect(view.queryByRole("region")).toBeNull();
  expect(view.getByText(POLICY_HISTORY_LABELS.versionNotLoaded)).toBeTruthy();

  leavePolicyVersion(view.container);
  expect(listPolicyVersions(view.container)).toEqual([2]);
});
