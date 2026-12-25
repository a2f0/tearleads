import { expect, test } from "bun:test";
import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { showEngineDirectoryAndGroups } from "./engineGroupNames";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-00000000000a";

function readModelWith(
  ...groups: ReadonlyArray<{
    readonly isBuiltin: boolean;
    readonly name: string;
    readonly nameUnreadable?: boolean;
  }>
) {
  return {
    appliedCursor: "cursor-1",
    dataUsage: null,
    directoryUsers: [],
    grants: [],
    groupMembers: [],
    groups: groups.map((group, index) => ({
      createdAt: "2026-11-01T00:00:00.000Z",
      groupId: `group-${index}`,
      keyEpoch: 1,
      keyFingerprint: "f".repeat(64),
      memberCount: 1,
      membersStateHash: null,
      nameUnreadable: false,
      stateHash: "a".repeat(64),
      stateVersion: 1,
      ...group,
    })),
    organizationId: ORGANIZATION_ID,
    paused: false,
    requesterIsAdmin: false,
    state: {
      cursor: "cursor-1",
      memberGroupId: "members",
      profileDocumentId: null,
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  } satisfies Record<string, unknown> as unknown as EngineOrgReadModelResult;
}

/** Shows the groups on a page whose sync runs, or does not, and answers what it asked. */
async function show(
  readModel: EngineOrgReadModelResult,
  options: { readonly signsOut?: boolean; readonly syncs?: boolean } = {},
) {
  const asked: unknown[] = [];
  let signedIn = true;
  const client = {
    dispatch: async (command: { readonly method: string }) => {
      if (command.method !== "syncStatus") {
        asked.push(command);
        return { kind: "syncStepped" };
      }
      if (options.signsOut) signedIn = false;
      const authenticated = options.syncs !== false;
      return {
        kind: "syncStatus",
        status: { authenticated, lifecycle: "active" },
      };
    },
  } as unknown as EngineClient;
  const tearleads = {
    identity: { signingFingerprint: null, snapshot: null },
    session: {
      authToken: null,
      captureSignIn: () => () => signedIn,
      userId: USER_ID,
    },
  } as unknown as Tearleads;
  const shown = showEngineDirectoryAndGroups({
    apiBaseUrl: "https://api.example/v1",
    client,
    readModel,
    tearleads,
    userId: USER_ID,
  });
  await Bun.sleep(5);
  return { asked, shown };
}

const builtin = { isBuiltin: true, name: "Admins" };
const custom = { isBuiltin: false, name: "" };

test("the groups are shown as they are stored, and sync is asked for the names", async () => {
  const { asked, shown } = await show(
    readModelWith(builtin, { isBuiltin: false, name: "Family" }, custom, {
      ...custom,
      nameUnreadable: true,
    }),
  );
  expect(
    shown?.groups.map(({ name, nameUnreadable }) => [name, nameUnreadable]),
  ).toEqual([
    ["Admins", false],
    ["Family", false],
    ["", false],
    ["", true],
  ]);
  expect(asked).toEqual([
    { method: "syncWantGroupNames", organizationId: ORGANIZATION_ID },
  ]);
});

test.each([
  ["there is no custom group", readModelWith(builtin), {}],
  ["sync does not run", readModelWith(custom), { syncs: false }],
  ["the user has signed out", readModelWith(custom), { signsOut: true }],
] as const)("nothing is asked if %s", async (_, readModel, options) => {
  const { asked, shown } = await show(readModel, options);
  expect(shown?.groups).toHaveLength(1);
  expect(asked).toEqual([]);
});
