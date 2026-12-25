import { afterEach, expect, mock, test } from "bun:test";
import {
  changeGroupWith,
  GROUP_CHANGE_AUTHOR,
  LISTED_AFTER_CHANGE,
  storedPolicy,
} from "../../../test/helpers/client/groupChangeTestRun";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import {
  addEngineUserToGroup,
  removeEngineUserFromGroup,
} from "./engineOrgGroupMembership";

afterEach(() => {
  mock.restore();
});

type Outcome = Readonly<Record<string, unknown>>;
const GROUP = { expectedGroupName: "Editors", groupId: "group-1" };

const addBob = (outcome: Outcome) =>
  changeGroupWith(outcome, (page) =>
    addEngineUserToGroup({ ...page, ...GROUP, targetUserId: "user-bob" }),
  );
const removeBob = (outcome: Outcome) =>
  changeGroupWith(outcome, (page) =>
    removeEngineUserFromGroup({ ...page, ...GROUP, removedUserId: "user-bob" }),
  );

for (const { change, operation } of [
  { change: addBob, operation: "addUserToGroup" },
  { change: removeBob, operation: "removeUserFromGroup" },
]) {
  test(`for ${operation}, the page names the person and the group`, async () => {
    const { asked, readModelApplied, result } = await change({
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
        operation,
        userId: "user-bob",
      },
    ] as never);
    expect(readModelApplied).toEqual([true]);
    expect(result.receipt?.head.version).toBe(3);
  });

  test(`${operation} is done if somebody else was faster`, async () => {
    const { readModelApplied, result } = await change({
      outcome: "already_so",
    });
    // The list of members on this device may still be the one from before.
    expect(readModelApplied).toEqual([false]);
    expect(result.receipt).toBeNull();
    expect(result.directoryAndGroups).toEqual(LISTED_AFTER_CHANGE as never);
  });

  test(`${operation} spares a group of another name`, async () => {
    await expect(
      change({ outcome: "other_group_name" }),
    ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
  });
}

test("nobody joins a group unless somebody vouches for them", async () => {
  await expect(addBob({ status: "unvouched" })).rejects.toBeInstanceOf(
    UnverifiedUserIdentityError,
  );
  await expect(
    addBob({ error: "these are not Bob's keys", status: "refused" }),
  ).rejects.toThrow("these are not Bob's keys");
});
