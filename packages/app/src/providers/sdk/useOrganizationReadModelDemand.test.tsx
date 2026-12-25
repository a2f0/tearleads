import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { createDomainScope } from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as IdentityEngineClient from "../engine/useIdentityEngineClient";
import type { RuntimeSnapshot } from "./TearleadsProvider";
import * as TearleadsProvider from "./TearleadsProvider";
import { useOrganizationReadModelDemand } from "./useOrganizationReadModelDemand";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";

afterEach(() => {
  cleanup();
  mock.restore();
});

function readModelWith(name: string) {
  const group = {
    createdAt: "2026-11-01T00:00:00.000Z",
    groupId: "00000000-0000-4000-8000-00000000000c",
    isBuiltin: false,
    keyEpoch: 1,
    keyFingerprint: null,
    memberCount: 1,
    membersStateHash: null,
    name,
    nameUnreadable: false,
    stateHash: "a".repeat(64),
    stateVersion: 1,
  };
  return {
    appliedCursor: "cursor-1",
    dataUsage: null,
    directoryUsers: [],
    grants: [],
    groupMembers: [],
    groups: [group],
    organizationId: ORGANIZATION_ID,
    paused: false,
    requesterIsAdmin: false,
    state: {
      cursor: "cursor-1",
      memberGroupId: "members",
      profileDocumentId: null,
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  };
}

function install() {
  let stored = "";
  const asked: string[] = [];
  const dispatch = async ({ method }: { readonly method: string }) => {
    asked.push(method);
    if (method === "syncStatus") {
      const status = { authenticated: true, lifecycle: "active" };
      return { kind: "syncStatus", status };
    }
    if (method === "syncWantGroupNames") return { kind: "syncStepped" };
    return { kind: "orgReadModel", readModel: readModelWith(stored) };
  };
  const listeners = new Map<string, () => void>();
  const client = {
    dispatch,
    subscribe: (slice: string, listener: () => void) => {
      listeners.set(slice, listener);
      return () => listeners.delete(slice);
    },
  } as unknown as EngineClient;
  const tearleads = {
    identity: { signingFingerprint: null, snapshot: null },
    network: { online: true },
    session: { authToken: null, captureSignIn: () => () => true, userId: ME },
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
  return {
    asked,
    listeners,
    /** The engine has stored a name, and says so. */
    store: async (name: string) => {
      stored = name;
      await act(async () => listeners.get("org-manager")?.());
    },
    shownName: () => view.result.current.projection?.groups[0]?.name,
    view,
  };
}

test("a group without a name is shown, and gets it once sync has read it", async () => {
  const { asked, listeners, shownName, store, view } = install();
  await waitFor(() => expect(shownName()).toBe(""));
  await waitFor(() => expect(asked).toContain("syncWantGroupNames"));

  await store("Family");
  await waitFor(() => expect(shownName()).toBe("Family"));
  view.unmount();
  expect(listeners.size).toBe(0);
});
