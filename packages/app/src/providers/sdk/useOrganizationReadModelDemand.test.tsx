import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { createDomainScope } from "@tearleads/client-sdk";
import { cacheEngineCustomGroupName } from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as IdentityEngineClient from "../engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "./TearleadsProvider";
import * as TearleadsProvider from "./TearleadsProvider";
import { useOrganizationReadModelDemand } from "./useOrganizationReadModelDemand";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";
const GROUP = "00000000-0000-4000-8000-00000000000c";
const STATE = "a".repeat(64);
const START = 1_800_000_000_000;

afterEach(() => {
  cleanup();
  mock.restore();
  setSystemTime();
  showDocument();
});

function hideDocument() {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: true,
  });
}

/** Gives the document its own property back. */
function showDocument() {
  Reflect.deleteProperty(document, "hidden");
}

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
  setSystemTime(START);
  const dispatch = mock(async () => ({ kind: "orgReadModel", readModel }));
  const listeners = new Map<string, () => void>();
  const client = {
    dispatch,
    subscribe: (slice: string, listener: () => void) => {
      listeners.set(slice, listener);
      return () => listeners.delete(slice);
    },
  } as unknown as EngineClient;
  /** A sync has finished, `seconds` after the page first read the names. */
  const syncAfter = async (seconds: number) => {
    setSystemTime(START + seconds * 1_000);
    await act(async () => listeners.get("explorer")?.());
  };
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
  return { client, dispatch, listeners, shownName, syncAfter, view };
}

test("a missed group name is read again after a sync, but not at once", async () => {
  const { client, dispatch, shownName, syncAfter } = install();
  await waitFor(() => expect(shownName()).toBe(""));
  cacheEngineCustomGroupName(client, GROUP, STATE, "Family");
  await syncAfter(9);
  expect(dispatch).toHaveBeenCalledTimes(1);

  await syncAfter(10);
  await waitFor(() => expect(shownName()).toBe("Family"));
  expect(dispatch).toHaveBeenCalledTimes(2);
  // Nothing is missing any more, so a sync is no reason to read again.
  await syncAfter(600);
  expect(dispatch).toHaveBeenCalledTimes(2);
});

test("a page that is hidden or gone does not ask again", async () => {
  const { dispatch, listeners, shownName, syncAfter, view } = install();
  await waitFor(() => expect(shownName()).toBe(""));
  hideDocument();
  await syncAfter(60);
  expect(dispatch).toHaveBeenCalledTimes(1);
  showDocument();
  await syncAfter(61);
  expect(dispatch).toHaveBeenCalledTimes(2);

  view.unmount();
  expect(listeners.size).toBe(0);
});
