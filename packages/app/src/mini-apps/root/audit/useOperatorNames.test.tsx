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
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import type { OrganizationRosterNamesState } from "../../../stores/org-manager/organizationRosterNamesState";
import { describeOperatorNames, useOperatorNames } from "./useOperatorNames";

const OPERATOR_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const CUSTOMER_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000002";
const ME = "00000000-0000-4000-8000-00000000000a";
const ADA = "00000000-0000-4000-8000-00000000000b";

afterEach(() => {
  cleanup();
  mock.restore();
});

function operatorRoster() {
  const user = (userId: string, profileDocumentId: string | null) => ({
    leaveRequest: null,
    profileDocumentId,
    signingKeyFingerprint: `fp-${userId}`,
    status: "active",
    twoFactorRequired: false,
    updatedAt: "2026-11-01T00:00:00.000Z",
    userId,
  });
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId: OPERATOR_ORGANIZATION_ID,
      profileDocumentId: null,
      users: [user(ME, null), user(ADA, "doc-ada")],
    },
    groups: [],
    memberGroupId: "members",
    readModelCursor: "cursor-1",
  } as unknown as OrganizationDirectoryAndGroups;
}

/** Signed in, offline, so the hook reads the locally projected roster. */
function installSignedIn(organizationId: string) {
  const loadRoster = mock(() => Promise.resolve(operatorRoster()));
  const contacts = {
    rows: [
      {
        documentId: "doc-ada",
        id: getRosterProfileDocumentLocalId({
          organizationId: OPERATOR_ORGANIZATION_ID,
          userId: ADA,
        }),
        title: "Ada Lovelace",
        updatedAt: "2026-11-02T00:00:00.000Z",
      },
    ],
  } as unknown as DocumentList;
  const tearleads = {
    documents: {
      list: () => Promise.resolve(contacts),
      subscribe: () => () => undefined,
    },
    logError: () => undefined,
    organizations: { loadLocalDirectoryAndGroups: loadRoster },
  } as unknown as Tearleads;
  const domainScope = createDomainScope();
  const runtimeFor = (signedIn: string) =>
    ({
      auth: {
        authToken: "token",
        isAuthenticated: true,
        organizationId: signedIn,
        userId: ME,
      },
      infra: { dbStatus: "ready", execSql: async () => [] },
      state: { domainScope, online: false },
    }) as unknown as RuntimeSnapshot;
  let runtime = runtimeFor(organizationId);
  spyOn(TearleadsProvider, "useTearleads").mockImplementation(() => tearleads);
  spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
    () => runtime,
  );
  return {
    loadRoster,
    signIn: (signedIn: string) => {
      runtime = runtimeFor(signedIn);
    },
  };
}

test("leaving the operator organization drops its names, and returning reloads them", async () => {
  const session = installSignedIn(OPERATOR_ORGANIZATION_ID);
  const view = renderHook(() => useOperatorNames(OPERATOR_ORGANIZATION_ID));
  await waitFor(() => expect(view.result.current.status).toBe("named"));
  expect(view.result.current).toEqual({
    names: new Map([[ADA, "Ada Lovelace"]]),
    status: "named",
  });

  session.signIn(CUSTOMER_ORGANIZATION_ID);
  view.rerender();
  expect(view.result.current).toEqual({ status: "otherOrganization" });
  expect(session.loadRoster).toHaveBeenCalledTimes(1);

  session.signIn(OPERATOR_ORGANIZATION_ID);
  view.rerender();
  // The names loaded before leaving are not shown again until they reload.
  expect(view.result.current).toEqual({ status: "loading" });
  await waitFor(() => expect(view.result.current.status).toBe("named"));
  expect(session.loadRoster).toHaveBeenCalledTimes(2);
});

const names = new Map([["user-1", "Ada Lovelace"]]);
const ready: OrganizationRosterNamesState = {
  directory: operatorRoster().directory,
  names,
  scopeKey: "scope",
  status: "ready",
};

test("names come only from the operator organization's own roster", () => {
  expect(
    describeOperatorNames({
      operatorOrganizationId: null,
      roster: ready,
      signedInOrganizationId: "operator",
    }),
  ).toEqual({ status: "unknown" });
  expect(
    describeOperatorNames({
      operatorOrganizationId: "operator",
      roster: ready,
      signedInOrganizationId: "customer",
    }),
  ).toEqual({ status: "otherOrganization" });
  expect(
    describeOperatorNames({
      operatorOrganizationId: "operator",
      roster: ready,
      signedInOrganizationId: "operator",
    }),
  ).toEqual({ names, status: "named" });
});

test("the roster's load state carries through while signed in to it", () => {
  const signedIn = {
    operatorOrganizationId: "operator",
    signedInOrganizationId: "operator",
  };
  expect(
    describeOperatorNames({
      ...signedIn,
      roster: { scopeKey: "scope", status: "loading" },
    }),
  ).toEqual({ status: "loading" });
  expect(
    describeOperatorNames({ ...signedIn, roster: { status: "inactive" } }),
  ).toEqual({ status: "loading" });
  expect(
    describeOperatorNames({
      ...signedIn,
      roster: { scopeKey: "scope", status: "failed" },
    }),
  ).toEqual({ status: "failed" });
  expect(
    describeOperatorNames({
      ...signedIn,
      roster: { ...ready, directory: null },
    }),
  ).toEqual({ status: "loading" });
});
