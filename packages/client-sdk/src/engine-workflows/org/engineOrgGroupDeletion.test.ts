import { afterEach, expect, mock, test } from "bun:test";
import {
  changeGroupWith,
  GROUP_CHANGE_AUTHOR,
  storedPolicy,
} from "../../../test/helpers/client/groupChangeTestRun";
import { deleteEngineOrganizationGroup } from "./engineOrgGroupLifecycle";

afterEach(() => {
  mock.restore();
});

const deleteGroup = (outcome: Readonly<Record<string, unknown>>) =>
  changeGroupWith(outcome, (page) =>
    deleteEngineOrganizationGroup({ ...page, groupId: "group-1" }),
  );

test("to delete a group, the page names only the group", async () => {
  const { asked, readModelApplied, result } = await deleteGroup({
    groupHead: null,
    outcome: "committed",
    readModelApplied: true,
    response: { organizationPolicy: storedPolicy("organization", "org-1") },
  });
  expect(asked).toEqual([
    { ...GROUP_CHANGE_AUTHOR, groupId: "group-1", operation: "deleteGroup" },
  ] as never);
  expect(readModelApplied).toEqual([true]);
  expect(result.organizationPolicy?.head.version).toBe(3);
});

test("a group that is gone already counts as deleted", async () => {
  const { readModelApplied, result } = await deleteGroup({
    outcome: "already_so",
  });
  // The list of groups on this device may still show it.
  expect(readModelApplied).toEqual([false]);
  expect(result).toEqual({
    deleted: true,
    groupId: "group-1",
    organizationId: "org-1",
    organizationPolicy: null,
  });
});
