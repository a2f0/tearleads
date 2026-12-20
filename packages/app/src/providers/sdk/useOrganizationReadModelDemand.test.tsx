import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { createDomainScope } from "@tearleads/client-sdk";
import { cacheEngineCustomGroupName } from "@tearleads/client-sdk/engine-workflows";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import * as IdentityEngineClient from "../engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "./TearleadsProvider";
import * as TearleadsProvider from "./TearleadsProvider";
import { useOrganizationReadModelDemand } from "./useOrganizationReadModelDemand";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";
const GROUP = "00000000-0000-4000-8000-00000000000c";
const STATE = "a".repeat(64);

afterEach(() => {
  cleanup();
  mock.restore();
});

const readModel = {
  appliedCursor: "cursor-1",
  dataUsage: null,
  directoryUsers: [],
  grants: [],
  groupMembers: [],
  groups: [
    {
      groupId: GROUP,
      isBuiltin: false,
      keyEpoch: 1,
      keyFingerprint: null,
      memberCount: 1,
      membersStateHash: null,
      name: "",
      sortOrder: 0,
      stateHash: STATE,
      stateVersion: 1,
    },
  ],
  organizationId: ORGANIZATION_ID,
  paused: false,
  state: {
    cursor: "cursor-1",
    memberGroupId: "members",
    profileDocumentId: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
  },
};

/** The page of somebody whose session cannot open the group's name yet. */
function install() {
  const dispatch = mock(async () => ({ kind: "orgReadModel", readModel }));
  const unsubscribe = mock(() => undefined);
  const client = {
    dispatch,
    // Nothing changes here that would make the page load again.
    subscribe: () => unsubscribe,
  } as unknown as EngineClient;
  const tearleads = {
    identity: { signingFingerprint: null },
    network: { online: true },
    runtime: {
      input: () => ({ auth: { isAuthenticated: false }, crypto: {} }),
    },
    session: { organizationId: null, userId: null },
  } as unknown as Tearleads;
  spyOn(TearleadsProvider, "useTearleads").mockImplementation(() => tearleads);
  spyOn(IdentityEngineClient, "useIdentityEngineClient").mockImplementation(
    () => client,
  );
  const appData = {
    auth: {
      isAuthenticated: true,
      organizationId: ORGANIZATION_ID,
      userId: ME,
    },
    infra: { dbStatus: "ready" },
    state: { domainScope: createDomainScope(), online: true },
  } as unknown as RuntimeSnapshot;
  const view = renderHook(() =>
    useOrganizationReadModelDemand({ appData, enabled: true }),
  );
  const shownName = () => view.result.current.projection?.groups[0]?.name;
  return { client, dispatch, shownName, view };
}

test("a group name that could not be read is read again by itself", async () => {
  const { client, dispatch, shownName } = install();
  await waitFor(() => expect(shownName()).toBe(""));
  expect(dispatch).toHaveBeenCalledTimes(1);

  cacheEngineCustomGroupName(client, GROUP, STATE, "Family");
  await waitFor(() => expect(shownName()).toBe("Family"), { timeout: 4_000 });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

test("a page that is gone does not ask again", async () => {
  const { dispatch, shownName, view } = install();
  await waitFor(() => expect(shownName()).toBe(""));
  view.unmount();
  await Bun.sleep(1_300);
  expect(dispatch).toHaveBeenCalledTimes(1);
});
