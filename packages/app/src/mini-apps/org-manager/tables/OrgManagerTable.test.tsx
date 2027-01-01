import { afterEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../test/helpers/compactTableFold";
import {
  createDirectoryFixture,
  createRosterUserFixture,
} from "../../../../test/helpers/org-manager/directoryFixtures";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import { DirectoryTable } from "../directory/DirectoryTable";
import { GrantTable } from "../grants/GrantTable";
import { makeGrant } from "../grants/grantFixtures.testUtils";
import { ORG_MANAGER_LABELS } from "../labels";

// What the org-manager tables do alike, seen through the tables themselves.

let restorePhoneLayout: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restorePhoneLayout?.();
  restorePhoneLayout = null;
  globalThis.localStorage.clear();
});

const HIDDEN_GRANT_COLUMNS_KEY = "tearleads.org-manager.grants:hidden-columns";

function renderRoster(
  props: Partial<ComponentProps<typeof DirectoryTable>> = {},
) {
  const users = ["user-alice", "user-bob", "user-carol"].map((userId) =>
    createRosterUserFixture({ userId }),
  );
  render(
    <DirectoryTable
      directory={createDirectoryFixture({ users })}
      pending={false}
      {...props}
    />,
  );
  return users.map(({ userId }) => {
    const row = screen.getByTitle(userId).closest("tr");
    if (!row) throw new Error(`Expected a row for ${userId}.`);
    return row;
  });
}

function renderGrants(props: Partial<ComponentProps<typeof GrantTable>> = {}) {
  render(
    <GrantTable
      canRevokeGrants
      emptyLabel={ORG_MANAGER_LABELS.noDirectContainerLinks}
      grants={[makeGrant()]}
      label={ORG_MANAGER_LABELS.grants}
      mutating={false}
      openGrantRoute={() => undefined}
      revokeGrant={() => undefined}
      {...props}
    />,
  );
  return screen.getByRole("table", { name: ORG_MANAGER_LABELS.grants });
}

test("the arrow keys move between rows, and Enter opens the focused one", () => {
  const selectUser = mock((_userId: string) => {});
  const rows = renderRoster({ selectUser });
  const [alice, bob] = rows;
  expect(rows.map((row) => row.tabIndex)).toEqual([0, -1, -1]);
  // The list that the page hands its arrow keys to.
  expect(alice?.closest("[data-keyboard-pane-primary]")).not.toBeNull();

  act(() => alice?.focus());
  fireEvent.keyDown(alice as HTMLElement, { key: "ArrowDown" });
  expect(document.activeElement).toBe(bob as HTMLElement);
  fireEvent.keyDown(bob as HTMLElement, { key: "Enter" });
  expect(selectUser.mock.calls).toEqual([["user-bob"]]);
});

test("rows that open nothing stay out of the Tab order", () => {
  for (const row of renderRoster()) {
    expect(row.hasAttribute("tabindex")).toBe(false);
  }
});

test("a hidden column is remembered, and is left out of a folded row too", () => {
  const view = renderGrants();
  fireEvent.click(
    screen.getByRole("button", { name: ORG_MANAGER_LABELS.columns }),
  );
  // The column that names the row is not offered.
  const offered = [
    ORG_MANAGER_LABELS.container,
    ORG_MANAGER_LABELS.access,
    ORG_MANAGER_LABELS.updated,
  ].map((label) => `${label} ${ORG_MANAGER_LABELS.columnsMenuStateOn}`);
  expect(screen.getAllByRole("checkbox")).toEqual(
    offered.map((name) => screen.getByRole("checkbox", { name })),
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: `${ORG_MANAGER_LABELS.access} ${ORG_MANAGER_LABELS.columnsMenuStateOn}`,
    }),
  );
  expect(view.textContent).not.toContain(ORG_MANAGER_LABELS.accessWrite);
  expect(globalThis.localStorage.getItem(HIDDEN_GRANT_COLUMNS_KEY)).toContain(
    "access",
  );

  cleanup();
  restorePhoneLayout = mockPhoneRoutedLayout();
  expect(getFoldedSecondaryTexts(renderGrants())).toEqual([
    [
      `${ORG_MANAGER_LABELS.updated}: ${formatMiniAppDate(makeGrant().updatedAt)}`,
    ],
  ]);
});

test("the inline Revoke asks about its grant without opening it", () => {
  const openGrantRoute = mock(() => {});
  const revokeGrant = mock((_grant: unknown) => {});
  renderGrants({ openGrantRoute, revokeGrant });
  fireEvent.click(
    screen.getByRole("button", { name: ORG_MANAGER_LABELS.revoke }),
  );
  expect(revokeGrant.mock.calls).toEqual([[makeGrant()]]);
  expect(openGrantRoute).not.toHaveBeenCalled();
});

test.each([{ canRevokeGrants: false }, { mutating: true }])(
  "the inline Revoke is disabled with %j",
  (props) => {
    renderGrants(props);
    expect(
      screen
        .getByRole("button", { name: ORG_MANAGER_LABELS.revoke })
        .hasAttribute("disabled"),
    ).toBe(true);
  },
);

test("a container whose name is blank shows its id", () => {
  const view = renderGrants({
    grants: [makeGrant({ containerDisplayName: "  " })],
  });
  expect(view.querySelector('[title="container-1"]')?.textContent).toBe(
    "container-1",
  );
});
