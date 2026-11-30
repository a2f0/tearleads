import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { compactFingerprint } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { GroupMembers } from "./GroupMembers";

afterEach(() => {
  cleanup();
});

test("group members use roster display names before user ids", () => {
  const namedUserId = "550e8400-e29b-41d4-a716-446655440000";
  const unnamedUserId = "550e8400-e29b-41d4-a716-446655440002";
  const view = render(
    <GroupMembers
      canMutateGroup={false}
      members={[
        { role: "member", userId: namedUserId },
        { role: "admin", userId: unnamedUserId },
        { role: "member", userId: "user-1" },
      ]}
      mutating={false}
      openRosterUser={() => undefined}
      profileDisplayNamesByUserId={new Map([[namedUserId, "Countess"]])}
      protectedUserId={null}
      protectSelf={false}
      removeMember={() => undefined}
      removingUserId={null}
      userId="user-1"
    />,
  );

  expect(view.getByText("Countess").getAttribute("title")).toBe(namedUserId);
  expect(
    view.getByText(compactFingerprint(unnamedUserId)).getAttribute("title"),
  ).toBe(unnamedUserId);
  expect(view.getByText(ORG_MANAGER_LABELS.self).getAttribute("title")).toBe(
    "user-1",
  );
});

const menuProps: ComponentProps<typeof GroupMembers> = {
  canMutateGroup: true,
  members: [
    { role: "admin", userId: "owner" },
    { role: "member", userId: "peer" },
  ],
  mutating: false,
  openRosterUser: () => undefined,
  profileDisplayNamesByUserId: new Map(),
  protectedUserId: null,
  protectSelf: false,
  removeMember: () => undefined,
  removingUserId: null,
  userId: "owner",
};

function removeItem(): HTMLElement | null {
  return screen.queryByRole("button", { name: ORG_MANAGER_LABELS.remove });
}

function memberRow(userId: string): HTMLElement {
  const row = screen.getByTitle(userId).closest(".org-manager-member-row");
  if (!(row instanceof HTMLElement)) {
    throw new Error(`Expected the member row for ${userId}.`);
  }
  return row;
}

test("a right-click anywhere on a member row opens its menu", () => {
  const removedUserIds: string[] = [];
  render(
    <GroupMembers
      {...menuProps}
      removeMember={(removedUserId) => removedUserIds.push(removedUserId)}
    />,
  );

  // The row itself, not the name button inside it.
  fireEvent.contextMenu(memberRow("peer"), { clientX: 10, clientY: 20 });
  const item = removeItem();
  expect(item).not.toBeNull();
  if (item) {
    fireEvent.click(item);
  }

  expect(removedUserIds).toEqual(["peer"]);
});

test("a member menu closed by lost authority stays closed when it returns", () => {
  const view = render(<GroupMembers {...menuProps} />);
  fireEvent.contextMenu(memberRow("peer"));
  expect(removeItem()).not.toBeNull();

  view.rerender(<GroupMembers {...menuProps} canMutateGroup={false} />);
  expect(removeItem()).toBeNull();
  view.rerender(<GroupMembers {...menuProps} />);
  expect(removeItem()).toBeNull();
});

test("a member menu closed by its member leaving stays closed on return", () => {
  const view = render(<GroupMembers {...menuProps} />);
  const withoutPeer = menuProps.members.filter(
    (member) => member.userId !== "peer",
  );

  for (const remaining of [withoutPeer, []]) {
    fireEvent.contextMenu(memberRow("peer"));
    expect(removeItem()).not.toBeNull();

    view.rerender(<GroupMembers {...menuProps} members={remaining} />);
    expect(removeItem()).toBeNull();
    view.rerender(<GroupMembers {...menuProps} />);
    expect(removeItem()).toBeNull();
  }
});
