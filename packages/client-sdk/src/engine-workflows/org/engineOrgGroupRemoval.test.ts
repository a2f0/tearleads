import { afterEach, expect, mock, test } from "bun:test";
import {
  changeGroupWith,
  GROUP_CHANGE_AUTHOR,
  LISTED_AFTER_CHANGE,
  storedPolicy,
} from "../../../test/helpers/client/groupChangeTestRun";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import { removeEngineUserFromGroup } from "./engineOrgGroupMembership";

afterEach(() => {
  mock.restore();
});

const removeBob = (outcome: Readonly<Record<string, unknown>>) =>
  changeGroupWith(outcome, (page) =>
    removeEngineUserFromGroup({
      ...page,
      expectedGroupName: "Editors",
      groupId: "group-1",
      removedUserId: "user-bob",
    }),
  );

test("to remove a person, the page names the person and the group", async () => {
  const { asked, readModelApplied, result } = await removeBob({
    groupHead: null,
    outcome: "committed",
    readModelApplied: true,
    response: { groupPolicy: storedPolicy("group", "group-1") },
  });
  expect(asked).toEqual([
    {
      ...GROUP_CHANGE_AUTHOR,
      chosenGroupName: "Editors",
      groupId: "group-1",
      operation: "removeUserFromGroup",
      userId: "user-bob",
    },
  ] as never);
  expect(readModelApplied).toEqual([true]);
  expect(result.receipt?.head.version).toBe(3);
});

test("a person who has left already counts as removed", async () => {
  const { readModelApplied, result } = await removeBob({
    outcome: "already_so",
  });
  // The list of members on this device may still show them.
  expect(readModelApplied).toEqual([false]);
  expect(result.receipt).toBeNull();
  expect(result.directoryAndGroups).toEqual(LISTED_AFTER_CHANGE as never);
});

test("nobody is removed from a group of another name", async () => {
  await expect(
    removeBob({ outcome: "other_group_name" }),
  ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
});
