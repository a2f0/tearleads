import { afterEach, expect, mock, test } from "bun:test";
import {
  changeGroupWith,
  GROUP_CHANGE_AUTHOR,
  LISTED_AFTER_CHANGE,
} from "../../../test/helpers/client/groupChangeTestRun";
import { createEngineOrganizationGroup } from "./engineOrgGroupLifecycle";

afterEach(() => {
  mock.restore();
});

const CREATED_AT = "2026-05-20T12:00:00.000Z";

const createGroup = (outcome: Readonly<Record<string, unknown>>) =>
  changeGroupWith(outcome, (page) =>
    createEngineOrganizationGroup({ ...page, name: " Family Care " }),
  );

test("to create a group, the page says only its name", async () => {
  const { asked, readModelApplied, result } = await createGroup({
    groupHead: {
      keyEpoch: 1,
      keyFingerprint: "group-fp",
      principalId: "group-1",
      principalType: "group",
      stateHash: "state-hash-1",
      version: 1,
    },
    outcome: "committed",
    readModelApplied: true,
    response: { group: { createdAt: CREATED_AT } },
  });
  const { groupId } = result;
  expect(asked).toEqual([
    {
      ...GROUP_CHANGE_AUTHOR,
      groupId,
      name: " Family Care ",
      operation: "createGroup",
    },
  ] as never);
  expect(readModelApplied).toEqual([true]);
  expect(result).toEqual({
    createdAt: CREATED_AT,
    currentState: {
      keyEpoch: 1,
      keyFingerprint: "group-fp",
      memberCount: 0,
      stateHash: "state-hash-1",
      version: 1,
    },
    directoryAndGroups: LISTED_AFTER_CHANGE,
    groupId,
    isBuiltin: false,
    name: "Family Care",
    nameUnreadable: false,
    organizationId: "org-1",
  } as never);
});

test("no second group gets the name of another", async () => {
  await expect(createGroup({ outcome: "name_in_use" })).rejects.toThrow(
    "already carries this name",
  );
});
