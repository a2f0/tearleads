import { afterEach, expect, test } from "bun:test";
import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useGroupDeletionConfirmation } from "./useGroupDeletionConfirmation";

afterEach(cleanup);

const group: OrganizationGroupSummary = {
  createdAt: "2026-05-20T12:00:00.000Z",
  currentState: null,
  groupId: "group-1",
  isBuiltin: false,
  name: "Operators",
  nameUnreadable: false,
  organizationId: "organization-1",
};

function renderConfirmation() {
  const deleted: string[] = [];
  const view = renderHook(useGroupDeletionConfirmation, {
    initialProps: {
      canDeleteGroup: (candidate: OrganizationGroupSummary) =>
        !candidate.isBuiltin,
      deleteGroup: async (id: string) => {
        deleted.push(id);
      },
      groups: [group],
      mutating: false,
    },
  });
  return { ...view, deleted };
}

test("clears confirmation when its group leaves the current organization view", () => {
  const view = renderConfirmation();
  act(() => view.result.current.request(group.groupId));
  expect(view.result.current.group).toEqual(group);
  const props = {
    canDeleteGroup: () => true,
    deleteGroup: async (id: string) => {
      view.deleted.push(id);
    },
    groups: [] as OrganizationGroupSummary[],
    mutating: false,
  };
  view.rerender(props);
  expect(view.result.current.group).toBeNull();
  view.rerender({ ...props, groups: [group] });
  expect(view.result.current.group).toBeNull();
  act(() => view.result.current.confirm());
  expect(view.deleted).toEqual([]);
});

for (const blockedBy of ["mutation", "permissions"] as const) {
  test(`rechecks ${blockedBy} before confirming or requesting deletion`, () => {
    const view = renderConfirmation();
    act(() => view.result.current.request(group.groupId));
    view.rerender({
      canDeleteGroup: () => blockedBy !== "permissions",
      deleteGroup: async (id) => {
        view.deleted.push(id);
      },
      groups: [group],
      mutating: blockedBy === "mutation",
    });
    expect(view.result.current.disabled).toBe(true);
    act(() => view.result.current.confirm());
    expect(view.deleted).toEqual([]);
    act(() => view.result.current.cancel());
    act(() => view.result.current.request(group.groupId));
    expect(view.result.current.group).toBeNull();
  });
}

test("stays open and busy until the deletion settles", async () => {
  const held = Promise.withResolvers<void>();
  const deleted: string[] = [];
  const view = renderHook(useGroupDeletionConfirmation, {
    initialProps: {
      canDeleteGroup: () => true,
      deleteGroup: (id: string) => {
        deleted.push(id);
        return held.promise;
      },
      groups: [group],
      mutating: false,
    },
  });
  act(() => view.result.current.request(group.groupId));
  expect(view.result.current.deleting).toBe(false);
  act(() => view.result.current.confirm());
  expect(view.result.current.group).toEqual(group);
  expect(view.result.current.deleting).toBe(true);

  act(() => {
    view.result.current.confirm();
    view.result.current.cancel();
  });
  expect(deleted).toEqual([group.groupId]);
  expect(view.result.current.deleting).toBe(true);

  // A refused deletion leaves the group in place; its error is shown behind.
  await act(async () => held.resolve());
  expect(view.result.current.group).toBeNull();
  expect(view.result.current.deleting).toBe(false);
});

test("a deletion left behind does not close the next confirmation", async () => {
  const held = Promise.withResolvers<void>();
  const props = {
    canDeleteGroup: () => true,
    deleteGroup: () => held.promise,
    groups: [group],
    mutating: false,
  };
  const view = renderHook(useGroupDeletionConfirmation, {
    initialProps: props,
  });
  act(() => view.result.current.request(group.groupId));
  act(() => view.result.current.confirm());
  const other = { ...group, groupId: "group-2" };
  view.rerender({ ...props, groups: [other] });
  act(() => view.result.current.request(other.groupId));
  await act(async () => held.resolve());
  expect(view.result.current.group).toEqual(other);
});
