import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type OrganizationDirectoryAndGroups,
  type Tearleads,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  createMemberNamesEngine,
  createRosterFixture,
} from "../../../test/helpers/org-manager/memberNamesEngine";
import * as IdentityEngine from "../../providers/engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as ReadModelDemand from "../../providers/sdk/useOrganizationReadModelDemand";
import { useTodoAssigneeRoster } from "./useTodoAssigneeRoster";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";
const GONE = "00000000-0000-4000-8000-00000000000d";

afterEach(() => {
  cleanup();
  mock.restore();
});

function roster(isOrgAdmin: boolean): OrganizationDirectoryAndGroups {
  const held = createRosterFixture(ORGANIZATION_ID, {
    [ME]: null,
    [ADA]: "doc-ada",
    [GONE]: null,
  });
  const users = held.directory.users.map((user) =>
    user.userId === GONE ? { ...user, status: "disabled" as const } : user,
  );
  return {
    ...held,
    directory: { ...held.directory, currentUser: { isOrgAdmin }, users },
  };
}

function install(
  readRoster: () => Promise<OrganizationDirectoryAndGroups | null>,
) {
  const engine = createMemberNamesEngine({
    names: { [ADA]: "Ada Lovelace" },
    readRoster,
  });
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    engine.client,
  );
  const logError = mock(() => undefined);
  const tearleads = { logError } as unknown as Tearleads;
  // Offline, so the read-model demand never subscribes and the hook reads
  // the locally projected directory.
  const runtime = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: ORGANIZATION_ID,
      userId: ME,
    },
    infra: { dbStatus: "ready", execSql: async () => [] },
    state: { domainScope: createDomainScope(), online: false },
  } as unknown as RuntimeSnapshot;
  spyOn(TearleadsProvider, "useTearleads").mockImplementation(() => tearleads);
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () => runtime,
  );
  return { engine, logError };
}

test.each([
  ["an admin", true],
  ["a member who is not an admin", false],
])(
  "%s sees the roster's active members with their profile names",
  async (_who, isOrgAdmin) => {
    const { engine } = install(async () => roster(isOrgAdmin));
    const view = renderHook(() => useTodoAssigneeRoster(ME));
    await waitFor(() => expect(view.result.current.loaded).toBe(true));
    expect(view.result.current.options).toEqual([
      { label: "You", userId: ME },
      { label: "Ada Lovelace", userId: ADA },
    ]);
    expect(view.result.current.labelFor(GONE)).toBe(
      "00000000… (not on roster)",
    );
    expect(engine.readNames).toHaveBeenCalledWith([ADA]);
  },
);

test("a failed roster read leaves only the viewer and reports it", async () => {
  const { logError } = install(() =>
    Promise.reject(new Error("database busy")),
  );
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(logError).toHaveBeenCalled());
  expect(view.result.current.loaded).toBe(false);
  expect(view.result.current.options).toEqual([{ label: "You", userId: ME }]);
});

test("a read-model revision keeps the loaded roster until the reload lands", async () => {
  const { engine } = install(async () => roster(true));
  let demand: ReturnType<
    typeof ReadModelDemand.useOrganizationReadModelDemand
  > = { projection: null, revision: 0, scope: null };
  spyOn(ReadModelDemand, "useOrganizationReadModelDemand").mockImplementation(
    () => demand,
  );
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(view.result.current.options).toHaveLength(2));

  demand = { ...demand, projection: roster(true), revision: 1 };
  view.rerender();
  // Same render as the bump: the reload has not landed, Ada is still offered.
  expect(view.result.current.options.map((option) => option.userId)).toEqual([
    ME,
    ADA,
  ]);
  // The reload from the revision's projection lands, names read again.
  await waitFor(() => expect(engine.readNames).toHaveBeenCalledTimes(2));
  expect(view.result.current.labelFor(ADA)).toBe("Ada Lovelace");
});
