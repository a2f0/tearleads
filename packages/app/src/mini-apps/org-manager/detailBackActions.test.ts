import { expect, test } from "bun:test";
import { resolveOrgManagerDetailBackVisibility } from "./detailBackActions";

const NONE = {
  hasSelectedGrant: false,
  hasSelectedGroup: false,
  hasSelectedUser: false,
} as const;

test.each([
  {
    description:
      "roster detail back surfaces with or without history (roster selection is not routed)",
    flag: "showRosterDetailBackAction" as const,
    selection: { hasSelectedUser: true },
    view: "directory" as const,
    withHistory: true,
  },
  {
    // Registering where the host can go back would turn its history pop into a
    // route push, and Back would alternate between the group and its list.
    description: "group detail back surfaces only with no history to pop",
    flag: "showGroupDetailBackAction" as const,
    selection: { hasSelectedGroup: true },
    view: "groups" as const,
    withHistory: false,
  },
  {
    description: "grant detail back surfaces only with no history to pop",
    flag: "showGrantDetailBackAction" as const,
    selection: { hasSelectedGrant: true },
    view: "grants" as const,
    withHistory: false,
  },
])("$description", ({ flag, selection, view, withHistory }) => {
  const withoutHistory = resolveOrgManagerDetailBackVisibility({
    ...NONE,
    ...selection,
    historyCanGoBack: false,
    view,
  });
  const afterHistory = resolveOrgManagerDetailBackVisibility({
    ...NONE,
    ...selection,
    historyCanGoBack: true,
    view,
  });

  expect(withoutHistory[flag]).toBe(true);
  expect(afterHistory[flag]).toBe(withHistory);
});

test("no back action without a selection", () => {
  const result = resolveOrgManagerDetailBackVisibility({
    ...NONE,
    historyCanGoBack: false,
    view: "groups",
  });

  expect(result).toEqual({
    showGrantDetailBackAction: false,
    showGroupDetailBackAction: false,
    showRosterDetailBackAction: false,
  });
});

test("the three back actions are mutually exclusive per view", () => {
  const groups = resolveOrgManagerDetailBackVisibility({
    hasSelectedGrant: true,
    hasSelectedGroup: true,
    hasSelectedUser: true,
    historyCanGoBack: false,
    view: "groups",
  });

  // Even with every selection set, only the active view's action shows.
  expect(groups).toEqual({
    showGrantDetailBackAction: false,
    showGroupDetailBackAction: true,
    showRosterDetailBackAction: false,
  });
});
