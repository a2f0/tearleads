import { expect, test } from "bun:test";
import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { deriveTodoAssigneeRoster } from "./todoAssignees";
import { todoDirectoryUser } from "./todoAssignees.testUtils";

type Directory = OrganizationDirectoryAndGroups["directory"];
type DirectoryUser = Directory["users"][number];

const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";
const BOB = "00000000-0000-4000-8000-00000000000c";
const GONE = "00000000-0000-4000-8000-00000000000d";

function user(userId: string, status: "active" | "disabled"): DirectoryUser {
  return todoDirectoryUser(userId, status);
}

function directory(users: DirectoryUser[]): Directory {
  return {
    currentUser: { isOrgAdmin: true },
    organizationId: "org",
    profileDocumentId: null,
    users,
  };
}

test("assignees are the roster's active entries, you first", () => {
  const roster = deriveTodoAssigneeRoster({
    currentUserId: ME,
    directory: directory([
      user(BOB, "active"),
      user(ME, "active"),
      user(ADA, "active"),
      user(GONE, "disabled"),
    ]),
    displayNames: new Map([
      [ADA, "Ada Lovelace"],
      [BOB, "Bob Ross"],
      [ME, "Me Myself"],
    ]),
  });
  expect(roster.loaded).toBe(true);
  expect(roster.options).toEqual([
    { label: "Me Myself (you)", userId: ME },
    { label: "Ada Lovelace", userId: ADA },
    { label: "Bob Ross", userId: BOB },
  ]);
});

test("an assignee no longer on the roster keeps a marked label", () => {
  const roster = deriveTodoAssigneeRoster({
    currentUserId: ME,
    directory: directory([user(ME, "active"), user(GONE, "disabled")]),
    displayNames: new Map([[GONE, "Gail"]]),
  });
  expect(roster.labelFor(GONE)).toBe("Gail (not on roster)");
  expect(roster.labelFor(ME)).toBe("You");
});

test('an unnamed profile titled "You" labels self as You and peers as compact ids', () => {
  const roster = deriveTodoAssigneeRoster({
    currentUserId: ME,
    directory: directory([user(ME, "active"), user(ADA, "active")]),
    displayNames: new Map([
      [ME, "You"],
      [ADA, "You"],
    ]),
  });
  expect(roster.labelFor(ME)).toBe("You");
  expect(roster.options[0]).toEqual({ label: "You", userId: ME });
  // A peer's unnamed "You" placeholder must never appear as "You".
  expect(roster.labelFor(ADA)).toBe("00000000…");
});

test("without names, members show as short ids", () => {
  const roster = deriveTodoAssigneeRoster({
    currentUserId: ME,
    directory: directory([user(ME, "active"), user(ADA, "active")]),
    displayNames: new Map(),
  });
  expect(roster.options.map((option) => option.label)).toEqual([
    "You",
    "00000000…",
  ]);
});

test("before the roster loads only you are offered, and nobody is marked", () => {
  const roster = deriveTodoAssigneeRoster({
    currentUserId: ME,
    directory: null,
    displayNames: new Map(),
  });
  expect(roster.loaded).toBe(false);
  expect(roster.options).toEqual([{ label: "You", userId: ME }]);
  expect(roster.labelFor(ADA)).toBe("00000000…");
});
