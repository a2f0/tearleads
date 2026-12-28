import { expect, test } from "bun:test";
import {
  type OrgManagerDetail,
  resolveOrgManagerDetailBack,
} from "./detailBackActions";
import type { OrgManagerView } from "./routes";

const NO_SELECTION = {
  hasSelectedGrant: false,
  hasSelectedGroup: false,
  hasSelectedPolicyVersion: false,
  hasSelectedUser: false,
} as const;
const EVERY_SELECTION = {
  hasSelectedGrant: true,
  hasSelectedGroup: true,
  hasSelectedPolicyVersion: true,
  hasSelectedUser: true,
} as const;

// Even with every selection set, only the active view's detail has a way back.
test.each([
  ["billing", null],
  ["directory", "user"],
  ["grants", "grant"],
  ["groups", "policyVersion"],
  ["menu", null],
  ["organization", "policyVersion"],
  ["usage", null],
] satisfies [OrgManagerView, OrgManagerDetail | null][])(
  "with no history to pop, Back on %s leaves %p",
  (view, detail) => {
    const host = { historyCanGoBack: false, view };
    expect(resolveOrgManagerDetailBack({ ...EVERY_SELECTION, ...host })).toBe(
      detail,
    );
    expect(
      resolveOrgManagerDetailBack({ ...NO_SELECTION, ...host }),
    ).toBeNull();
  },
);

test("a group's policy version steps back to the group, then to the groups", () => {
  const group = {
    ...NO_SELECTION,
    hasSelectedGroup: true,
    historyCanGoBack: false,
    view: "groups",
  } as const;
  expect(
    resolveOrgManagerDetailBack({ ...group, hasSelectedPolicyVersion: true }),
  ).toBe("policyVersion");
  expect(resolveOrgManagerDetailBack(group)).toBe("group");
});

// Registering where the host can go back would turn its history pop into a
// route push, and Back would alternate between a detail and its list. Roster
// selection is not routed, so no history holds it.
test.each([
  ["directory", "user"],
  ["grants", null],
  ["groups", null],
  ["organization", null],
] satisfies [OrgManagerView, OrgManagerDetail | null][])(
  "with history to pop, Back on %s leaves %p",
  (view, detail) => {
    expect(
      resolveOrgManagerDetailBack({
        ...EVERY_SELECTION,
        historyCanGoBack: true,
        view,
      }),
    ).toBe(detail);
  },
);
