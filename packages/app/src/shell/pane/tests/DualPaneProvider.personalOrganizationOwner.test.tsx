import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import {
  getPaneUserId,
  interact,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { renderSeededDemo } from "../../../../test/helpers/dual-pane/dualPaneMiniAppKit";
import {
  addPeerToAdminsGroup,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { ORG_MANAGER_LABELS } from "../../../mini-apps/org-manager/labels";
import { useOrganizationBilling } from "../../../providers/billing/BillingProvider";
import { createOrganizationViaEngine } from "../../../providers/engine/engineOrgProvision";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import {
  OrgManagerProvider,
  useOrgManagerActions,
} from "../../../stores/org-manager/OrgManagerProvider";
import { type PaneSide, usePaneSide } from "../dual-pane";

interface PeerOrgHandles {
  billing: ReturnType<typeof useOrganizationBilling>;
  orgManager: ReturnType<typeof useOrgManagerActions>;
  apiBaseUrl: string | undefined;
}

function CapturePeerOrgHandlesInner({
  handles,
}: {
  handles: Partial<Record<PaneSide, PeerOrgHandles>>;
}) {
  const side = usePaneSide();
  const billing = useOrganizationBilling();
  const orgManager = useOrgManagerActions();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  useEffect(() => {
    handles[side] = { apiBaseUrl, billing, orgManager };
  }, [apiBaseUrl, billing, handles, orgManager, side]);
  return null;
}

function CapturePeerOrgHandles({
  handles,
}: {
  handles: Partial<Record<PaneSide, PeerOrgHandles>>;
}) {
  return (
    <OrgManagerProvider>
      <CapturePeerOrgHandlesInner handles={handles} />
    </OrgManagerProvider>
  );
}

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("Peer 2 cannot remove Peer 1 from the personal org after becoming an admin", async () => {
  useTestApiAppHandlers();
  const handles: Partial<Record<PaneSide, PeerOrgHandles>> = {};
  const { leftPane, rightPane, leftRuntime, rightRuntime } =
    await renderSeededDemo({
      children: <CapturePeerOrgHandles handles={handles} />,
    });
  const rightOrgManager = () => {
    invariant(handles.right, "Expected right org handles.");
    return handles.right.orgManager;
  };
  const ownerId = getPaneUserId(leftPane);
  await addPeerToAdminsGroup(leftPane, getPaneUserId(rightPane));
  const organizationId = leftRuntime.session.organizationId;
  invariant(organizationId, "Expected Peer 1 organization.");
  await interact(() => rightRuntime.session.setOrganizationId(organizationId));
  const before = await act(() => rightOrgManager().loadDirectoryAndGroups());
  invariant(before, "Expected Peer 2 to load Peer 1's org.");
  expect(before.directory.currentUser.isOrgAdmin).toBe(true);
  expect(before.directory.users).toContainEqual(
    expect.objectContaining({
      userId: ownerId,
      isSelf: false,
      isPersonalOrganizationOwner: true,
      status: "active",
    }),
  );
  const admins = before.groups.find((group) => group.isBuiltin);
  invariant(admins, "Expected Admins group.");

  await openOrgManager(rightPane);
  await interact(() =>
    fireEvent.click(within(rightPane).getByRole("button", { name: "Groups" })),
  );
  await interact(() => fireEvent.click(within(rightPane).getByText("Admins")));
  const ownerRow = await waitFor(() => {
    const row = within(rightPane)
      .getByTitle(ORG_MANAGER_LABELS.personalOrganizationOwnerProtection)
      .closest<HTMLElement>(".org-manager-member-row");
    invariant(row, "Expected the owner's group member row.");
    return row;
  });
  // Remove lives in the row's kebab menu, which renders outside the pane.
  await interact(() =>
    fireEvent.click(
      within(ownerRow).getByRole("button", { name: /^Actions for /u }),
    ),
  );
  expect(
    within(document.body)
      .getByRole("button", { name: ORG_MANAGER_LABELS.remove })
      .hasAttribute("disabled"),
  ).toBe(true);

  // Bypass the UI and send the fully signed group + org successors produced
  // by the real client engine, including container rekeying for the shrinking Admins set.
  const requestStart = listProxiedApiRequests().length;
  await act(async () => {
    await expect(
      rightOrgManager().removeUserFromGroup(admins.groupId, ownerId, "Admins"),
    ).rejects.toThrow(
      /Group (policy|membership) update failed|must remain an active member/u,
    );
  });
  const rejectedCommit = listProxiedApiRequests()
    .slice(requestStart)
    .find((request) =>
      new URL(request.url).pathname.endsWith("/policy-commit"),
    );
  expect(rejectedCommit?.status).toBe(409);
  expect(JSON.parse(rejectedCommit?.responseBody ?? "null")).toEqual({
    error: "Personal organization owner must remain an active member and admin",
  });
  const after = await act(() => rightOrgManager().loadDirectoryAndGroups());
  expect(after?.directory).toEqual(before.directory);
  expect(after?.groups).toEqual(before.groups);
}, 120_000);

test("a custom org still allows another admin to remove its creator from Admins", async () => {
  useTestApiAppHandlers();
  const handles: Partial<Record<PaneSide, PeerOrgHandles>> = {};
  const { leftEngineClient, leftPane, leftRuntime, rightPane, rightRuntime } =
    await renderSeededDemo({
      children: <CapturePeerOrgHandles handles={handles} />,
    });
  const leftHandles = () => {
    invariant(handles.left, "Expected left org handles.");
    return handles.left;
  };
  const rightHandles = () => {
    invariant(handles.right, "Expected right org handles.");
    return handles.right;
  };
  const creatorId = getPaneUserId(leftPane);
  const personalOrganizationId = leftRuntime.session.organizationId;
  const custom = await act(() =>
    leftEngineClient
      ? createOrganizationViaEngine(
          leftEngineClient,
          leftRuntime,
          leftHandles().apiBaseUrl,
          { organizationProfileName: "Shared organization" },
        )
      : leftRuntime.session.createOrganization({
          organizationProfileName: "Shared organization",
        }),
  );
  invariant(custom, "Expected custom organization.");
  const customOrgRequestStart = listProxiedApiRequests().length;
  await interact(() => leftRuntime.session.setContext(custom));
  const { organizationId } = custom;
  expect(organizationId).not.toBe(personalOrganizationId);
  const startedTrial = await act(() => leftHandles().billing.startTrial());
  expect(startedTrial).toBe(true);
  const creatorDirectory = await act(() =>
    leftHandles().orgManager.loadDirectoryAndGroups(),
  );
  const adminGroup = creatorDirectory?.groups.find((group) => group.isBuiltin);
  invariant(
    creatorDirectory && adminGroup,
    "Expected custom organization groups.",
  );
  for (const [groupId, expectedGroupName] of [
    [creatorDirectory.memberGroupId, "Members"],
    [adminGroup.groupId, "Admins"],
  ] as const) {
    await act(() =>
      leftHandles().orgManager.addUserToGroup(
        groupId,
        getPaneUserId(rightPane),
        expectedGroupName,
      ),
    );
  }
  await interact(() => rightRuntime.session.setOrganizationId(organizationId));
  const before = await act(() =>
    rightHandles().orgManager.loadDirectoryAndGroups(),
  );
  invariant(before, "Expected custom organization directory.");
  expect(
    before.directory.users.every((user) => !user.isPersonalOrganizationOwner),
  ).toBe(true);
  const admins = before.groups.find((group) => group.isBuiltin);
  invariant(admins, "Expected custom organization Admins.");
  await act(async () => {
    await rightHandles().orgManager.removeUserFromGroup(
      admins.groupId,
      creatorId,
      "Admins",
    );
  });
  const remaining = await act(() =>
    rightHandles().orgManager.loadGroupMembers(admins.groupId),
  );
  expect(remaining?.members.map((member) => member.userId)).toEqual([
    getPaneUserId(rightPane),
  ]);
  const after = await act(() =>
    rightHandles().orgManager.loadDirectoryAndGroups(),
  );
  expect(after?.directory.users).toContainEqual(
    expect.objectContaining({
      userId: creatorId,
      status: "active",
      isPersonalOrganizationOwner: false,
    }),
  );
  // DemoPeerRosterSeeder must stay scoped to each pane's personal org so only
  // the three explicit test mutations commit policy updates on the custom org.
  const customPolicyCommits = listProxiedApiRequests()
    .slice(customOrgRequestStart)
    .filter(
      (request) =>
        request.method === "PUT" &&
        new URL(request.url).pathname.startsWith(
          `/organizations/${organizationId}/groups/`,
        ) &&
        new URL(request.url).pathname.endsWith("/policy-commit"),
    );
  expect(customPolicyCommits.map((request) => request.status)).toEqual([
    200, 200, 200,
  ]);
}, 120_000);
