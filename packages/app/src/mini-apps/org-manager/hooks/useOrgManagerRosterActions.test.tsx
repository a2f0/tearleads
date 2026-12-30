import { afterEach, expect, test } from "bun:test";
import type { OrganizationDirectory } from "@tearleads/client-sdk";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import {
  createDirectoryFixture,
  createRosterUserFixture,
} from "../../../../test/helpers/org-manager/directoryFixtures";
import type { OpenMiniAppRequest } from "../../types";
import { useOrgManagerRosterActions } from "./useOrgManagerRosterActions";

afterEach(() => cleanup());

function requireCapturedAction(
  action: ((userId: string) => void) | null,
): (userId: string) => void {
  if (!action) {
    throw new Error("Expected roster actions to be captured");
  }
  return action;
}

function RosterActionsProbe({
  capture,
  openMiniApp,
}: {
  capture: (importRosterUserIntoContacts: (userId: string) => void) => void;
  openMiniApp: (request: OpenMiniAppRequest) => void;
}) {
  const { importRosterUserIntoContacts } = useOrgManagerRosterActions({
    authUserId: "self",
    canDisableRosterUsers: false,
    contextMenu: null,
    directory: null,
    openMiniApp,
    selectUser: () => undefined,
    selectedRosterUser: null,
  });
  useEffect(
    () => capture(importRosterUserIntoContacts),
    [capture, importRosterUserIntoContacts],
  );
  return null;
}

test("import into contacts imports immediately, not via the import dialog route", () => {
  const requests: OpenMiniAppRequest[] = [];
  let importRosterUserIntoContacts: ((userId: string) => void) | null = null;
  render(
    <RosterActionsProbe
      capture={(next) => {
        importRosterUserIntoContacts = next;
      }}
      openMiniApp={(request) => requests.push(request)}
    />,
  );
  requireCapturedAction(importRosterUserIntoContacts)("user-1");

  expect(requests).toHaveLength(1);
  const request = requests[0];
  expect(request?.appId).toBe("contacts");
  expect(request?.message).toEqual({
    appId: "contacts",
    type: "import-contact",
    userId: "user-1",
  });
  // The contact is created directly, so Contacts is not routed to its import
  // dialog anymore.
  expect(request?.pathSegments).toBeUndefined();
});

test("only organization admins with write access on Roster Profiles may open profiles for editing", () => {
  const selfUser = createRosterUserFixture({
    profileDocumentId: null,
    userId: "self",
  });
  const peerUser = createRosterUserFixture({
    profileDocumentId: null,
    userId: "peer",
  });
  const memberDirectory: OrganizationDirectory = createDirectoryFixture({
    currentUser: { isOrgAdmin: false },
    users: [selfUser, peerUser],
  });
  const adminDirectory: OrganizationDirectory = createDirectoryFixture({
    currentUser: { isOrgAdmin: true },
    users: [selfUser, peerUser],
  });

  // Non-admin members hold read-only access on Roster Profiles (even for self).
  const opened: Array<string | null> = [];
  const memberHook = renderHook(() =>
    useOrgManagerRosterActions({
      authUserId: "self",
      canDisableRosterUsers: false,
      contextMenu: {
        id: { kind: "directory-user", userId: "self" },
        position: { x: 0, y: 0 },
      },
      directory: memberDirectory,
      openMiniApp: () => undefined,
      selectUser: (userId) => opened.push(userId),
      selectedRosterUser: selfUser,
    }),
  );
  expect(memberHook.result.current.canUpdateSelectedRosterEntry).toBe(false);
  expect(memberHook.result.current.canEditContextMenuRosterUser).toBe(false);
  act(() => memberHook.result.current.openRosterUserForEditing("self"));
  act(() => memberHook.result.current.openRosterUserForEditing("peer"));
  expect(opened).toEqual([]);
  expect(memberHook.result.current.rosterProfileEditRequest).toBeNull();

  // Admins hold admin access on Roster Profiles and may edit any roster user.
  const adminHook = renderHook(() =>
    useOrgManagerRosterActions({
      authUserId: "self",
      canDisableRosterUsers: true,
      contextMenu: {
        id: { kind: "directory-user", userId: "peer" },
        position: { x: 0, y: 0 },
      },
      directory: adminDirectory,
      openMiniApp: () => undefined,
      selectUser: (userId) => opened.push(userId),
      selectedRosterUser: selfUser,
    }),
  );
  expect(adminHook.result.current.canUpdateSelectedRosterEntry).toBe(true);
  expect(adminHook.result.current.canEditContextMenuRosterUser).toBe(true);
  act(() => adminHook.result.current.openRosterUserForEditing("self"));
  expect(opened).toEqual(["self"]);
  expect(adminHook.result.current.rosterProfileEditRequest?.userId).toBe(
    "self",
  );

  act(() => adminHook.result.current.clearRosterProfileEditRequest());
  expect(adminHook.result.current.rosterProfileEditRequest).toBeNull();
});
