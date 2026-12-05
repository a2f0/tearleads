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
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { RuntimeSnapshot } from "../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import { useOrganizationRosterNames } from "./useOrganizationRosterNames";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";

afterEach(() => {
  cleanup();
  mock.restore();
});

const roster = {
  directory: {
    currentUser: { isOrgAdmin: true },
    organizationId: ORGANIZATION_ID,
    profileDocumentId: null,
    users: [
      { profileDocumentId: null, status: "active", userId: ME },
      { profileDocumentId: "doc-ada", status: "active", userId: ADA },
    ],
  },
} as unknown as OrganizationDirectoryAndGroups;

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

function deferred<Value>() {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<Value>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, reject, resolve };
}

test("a superseded reload that fails neither fails the roster nor hides the newer one", async () => {
  const reads = [deferred<DocumentList>(), deferred<DocumentList>()];
  let read = 0;
  let onDocument: (document: { documentId: string }) => void = () => undefined;
  const logError = mock(() => undefined);
  const tearleads = {
    documents: {
      list: () => reads[read++]?.promise,
      subscribe: (listener: typeof onDocument) => {
        onDocument = listener;
        return () => undefined;
      },
    },
    logError,
    organizations: { loadLocalDirectoryAndGroups: async () => roster },
  } as unknown as Tearleads;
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
  const statuses: string[] = [];
  const view = renderHook(() => {
    const state = useOrganizationRosterNames({
      enabled: true,
      failureMessage: "Failed to load the roster",
    });
    statuses.push(state.status);
    return state;
  });
  await waitFor(() => expect(read).toBe(1));

  // A profile changes while the first read is pending, starting a second.
  act(() => onDocument({ documentId: "doc-ada" }));
  expect(read).toBe(2);
  await act(async () => {
    reads[0]?.reject(new Error("database busy"));
  });
  await act(async () => {
    reads[1]?.resolve(contacts);
  });

  await waitFor(() => expect(view.result.current.status).toBe("ready"));
  expect(statuses).not.toContain("failed");
  expect(logError).toHaveBeenCalledTimes(1);
});
