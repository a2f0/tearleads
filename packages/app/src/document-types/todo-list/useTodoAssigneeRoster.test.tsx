import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type {
  DocumentList,
  OrganizationDirectoryAndGroups,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  createDomainScope,
  getRosterProfileDocumentLocalId,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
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

function directoryAndGroups(isOrgAdmin: boolean) {
  const user = (userId: string, status: string, profileDocumentId = null) => ({
    leaveRequest: null,
    profileDocumentId,
    signingKeyFingerprint: `fp-${userId}`,
    status,
    twoFactorRequired: false,
    updatedAt: "2026-11-01T00:00:00.000Z",
    userId,
  });
  return {
    directory: {
      currentUser: { isOrgAdmin },
      organizationId: ORGANIZATION_ID,
      profileDocumentId: null,
      users: [
        user(ME, "active"),
        { ...user(ADA, "active"), profileDocumentId: "doc-ada" },
        user(GONE, "disabled"),
      ],
    },
    groups: [],
    memberGroupId: "members",
    readModelCursor: "cursor-1",
  } as unknown as OrganizationDirectoryAndGroups;
}

const contacts = {
  rows: [
    {
      documentId: "doc-ada",
      id: getRosterProfileDocumentLocalId({
        organizationId: ORGANIZATION_ID,
        userId: ADA,
      }),
      title: "Ada Lovelace",
      updatedAt: "2026-11-02T00:00:00.000Z",
    },
  ],
} as unknown as DocumentList;

function install(input: {
  readonly directory: Promise<OrganizationDirectoryAndGroups | null>;
}) {
  const list = mock(() => Promise.resolve(contacts));
  const logError = mock(() => undefined);
  const tearleads = {
    documents: { list, subscribe: () => () => undefined },
    logError,
    organizations: { loadLocalDirectoryAndGroups: () => input.directory },
  } as unknown as Tearleads;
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
  return { list, logError };
}

test("an admin sees the roster's active members with their profile names", async () => {
  const { list } = install({
    directory: Promise.resolve(directoryAndGroups(true)),
  });
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(view.result.current.loaded).toBe(true));
  expect(view.result.current.options).toEqual([
    { label: "You", userId: ME },
    { label: "Ada Lovelace", userId: ADA },
  ]);
  expect(view.result.current.labelFor(GONE)).toBe("00000000… (not on roster)");
  expect(list).toHaveBeenCalledWith({ documentKind: "contact" });
});

test("a member who is not an admin also sees roster profile names", async () => {
  const { list } = install({
    directory: Promise.resolve(directoryAndGroups(false)),
  });
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(view.result.current.loaded).toBe(true));
  expect(view.result.current.options).toEqual([
    { label: "You", userId: ME },
    { label: "Ada Lovelace", userId: ADA },
  ]);
  expect(list).toHaveBeenCalledWith({ documentKind: "contact" });
});

test("a failed roster read leaves only the viewer and reports it", async () => {
  const { logError } = install({
    directory: Promise.reject(new Error("database busy")),
  });
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(logError).toHaveBeenCalled());
  expect(view.result.current.loaded).toBe(false);
  expect(view.result.current.options).toEqual([{ label: "You", userId: ME }]);
});

test("a read-model revision keeps the loaded roster until the reload lands", async () => {
  const { list } = install({
    directory: Promise.resolve(directoryAndGroups(true)),
  });
  let demand: ReturnType<
    typeof ReadModelDemand.useOrganizationReadModelDemand
  > = { projection: null, revision: 0, scope: null };
  spyOn(ReadModelDemand, "useOrganizationReadModelDemand").mockImplementation(
    () => demand,
  );
  const view = renderHook(() => useTodoAssigneeRoster(ME));
  await waitFor(() => expect(view.result.current.options).toHaveLength(2));

  demand = { ...demand, projection: directoryAndGroups(true), revision: 1 };
  view.rerender();
  // Same render as the bump: the reload has not landed, Ada is still offered.
  expect(view.result.current.options.map((option) => option.userId)).toEqual([
    ME,
    ADA,
  ]);
  // The reload from the revision's projection lands, names read again.
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(view.result.current.labelFor(ADA)).toBe("Ada Lovelace");
});
