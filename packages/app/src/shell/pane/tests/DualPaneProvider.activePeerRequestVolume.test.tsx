import { afterEach, expect, test } from "bun:test";
import type { ContainerContentsStore } from "@tearleads/client-sdk";
import { isCommitOrganizationGroupPolicyRequest } from "@tearleads/validators/request";
import { isOrganizationReadModelResponse } from "@tearleads/validators/response";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { waitForAppTestRuntimeQuiet } from "../../../../test/helpers/appRuntimeIdle";
import { ContainerTreeProbe } from "../../../../test/helpers/dual-pane/ContainerTreeProbe";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  getPaneUserId,
  interact,
  POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  renderDualPane,
  waitForDualPaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import { importPeerIntoRoster } from "../../../../test/helpers/dual-pane/dualPaneRosterKit";
import {
  addPeerToAdminsGroup,
  createOrganizationGroup,
  openOrgManager,
} from "../../../../test/helpers/dual-pane/dualPaneSharingKit";
import { createPeerIdentityLink } from "../../../../test/helpers/identity/identityLinkFixtures";
import { waitForPersonalBootstrap } from "../../../../test/helpers/identity/waitForPersonalBootstrap";
import { dropNextMswServerEventWhere } from "../../../../test/helpers/msw/eventDropRules";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { organizationSwitcherOptions } from "../../../../test/helpers/organizationSwitcherOptions";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { waitForCondition } from "../../../../test/helpers/waitForCondition";
import type { PaneSide } from "../dual-pane";

interface AuthenticatedSessionResponse {
  organizationId?: unknown;
  token?: unknown;
  userId?: unknown;
}

const PRE_MUTATION_NETWORK_QUIET_MS = 500;
const GROUP_MUTATION_TIMEOUT_MS = 10_000;

function readAuthenticatedSession(userId: string): {
  authorization: string;
  organizationId: string;
} {
  for (const request of listProxiedApiRequests()) {
    if (
      request.method !== "POST" ||
      requestPath(request.url) !== "/auth/verify" ||
      request.status !== 200
    ) {
      continue;
    }
    const response = JSON.parse(
      request.responseBody,
    ) as AuthenticatedSessionResponse;
    if (
      response.userId === userId &&
      typeof response.token === "string" &&
      typeof response.organizationId === "string"
    ) {
      return {
        authorization: `Bearer ${response.token}`,
        organizationId: response.organizationId,
      };
    }
  }

  throw new Error(`Authenticated session for ${userId} was not recorded.`);
}

function isContainerOrDocumentRequest(url: string): boolean {
  return /^\/(?:containers|documents)(?:\/|$)/u.test(requestPath(url));
}

// The roster profile documents and custom groups of the founder organization,
// as the latest snapshot the peer read of it lists them.
function readFounderOrganizationTargets(input: {
  organizationId: string;
  peerAuthorization: string;
}): {
  readonly customGroupIds: string[];
  readonly profileDocumentIds: string[];
} {
  const readModelPath = `/organizations/${input.organizationId}/read-model`;
  for (const request of listProxiedApiRequests().toReversed()) {
    if (
      request.authorization !== input.peerAuthorization ||
      request.method !== "GET" ||
      request.status !== 200 ||
      requestPath(request.url) !== readModelPath
    ) {
      continue;
    }
    const readModel: unknown = JSON.parse(request.responseBody);
    invariant(
      isOrganizationReadModelResponse(readModel),
      "Expected an organization read model.",
    );
    const { directory, groups } = readModel.lanes;
    if (!directory || !groups) continue;
    return {
      customGroupIds: groups.groups.flatMap((group) =>
        group.isBuiltin ? [] : [group.groupId],
      ),
      profileDocumentIds: directory.users.flatMap((user) =>
        user.profileDocumentId ? [user.profileDocumentId] : [],
      ),
    };
  }
  throw new Error(
    "Peer did not read the founder organization's directory and groups.",
  );
}

// A completed pull of the document: on its own, or within a batch.
function hasPeerPulledDocument(
  peerAuthorization: string,
  documentId: string,
): boolean {
  return listProxiedApiRequests().some(
    (request) =>
      request.authorization === peerAuthorization &&
      request.method === "POST" &&
      request.status === 200 &&
      (requestPath(request.url) === `/documents/${documentId}/sync` ||
        (requestPath(request.url) === "/documents/pulls/query" &&
          (request.requestBody ?? "").includes(documentId))),
  );
}

async function waitForPeerGetRequest(input: {
  readonly failureMessage: string;
  readonly path: string;
  readonly peerAuthorization: string;
  readonly requireOkStatus?: boolean;
  readonly startIndex: number;
}): Promise<void> {
  await waitForCondition(
    () =>
      listProxiedApiRequests()
        .slice(input.startIndex)
        .some(
          (request) =>
            request.authorization === input.peerAuthorization &&
            request.method === "GET" &&
            (!input.requireOkStatus || request.status === 200) &&
            requestPath(request.url) === input.path,
        ),
    input.failureMessage,
    POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  );
}

async function waitForNetworkQuietWindow(): Promise<void> {
  const settled = await waitForAppTestRuntimeQuiet({
    // Switching the active organization or reconciling a peer group commit
    // can schedule trailing pulls. Flush React commits in short act slices
    // and require a quiet window spanning two ticks so bootstrap or fanout
    // traffic cannot escape the slice.
    quietMs: PRE_MUTATION_NETWORK_QUIET_MS,
    timeoutMs: POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  });
  expect(settled).toBe(true);
}

async function switchMountedOrgManagerToForeignOrganization(input: {
  founderOrganizationId: string;
  trees: Map<PaneSide, ContainerContentsStore>;
  pane: HTMLElement;
  peerAuthorization: string;
}) {
  await openOrgManager(input.pane);
  const organizationSelect = within(input.pane).getByRole("combobox", {
    name: "Organizations",
  });
  invariant(
    organizationSelect instanceof HTMLButtonElement,
    "Expected organization switcher.",
  );
  await interact(() => {
    fireEvent.click(organizationSelect);
  });
  const foreignOrganizationOption = await waitFor(() => {
    const options = organizationSwitcherOptions(input.pane);
    expect(options.length).toBeGreaterThanOrEqual(2);
    const option = options.find(
      (candidate) => candidate.getAttribute("aria-selected") === "false",
    );
    invariant(option, "Expected a foreign organization option.");
    return option;
  });

  const switchRequestStartIndex = listProxiedApiRequests().length;
  await interact(() => {
    fireEvent.click(foreignOrganizationOption);
  });
  await waitForPeerGetRequest({
    failureMessage:
      "Peer Org Manager did not load the founder organization read model.",
    path: `/organizations/${input.founderOrganizationId}/read-model`,
    peerAuthorization: input.peerAuthorization,
    startIndex: switchRequestStartIndex,
  });
  // Network silence alone can precede a bootstrap poll. Observe the signed
  // foreign Trash in the actual provider tree before measuring the mutation.
  await waitForCondition(
    () => {
      const nodes = input.trees.get("right")?.getSnapshot().nodes ?? [];
      const root = nodes.find(
        (node) =>
          node.organizationId === input.founderOrganizationId &&
          node.parentId === null &&
          !node.systemSlot,
      );
      return Boolean(
        root &&
          nodes.some(
            (node) =>
              node.parentId === root.id &&
              node.name === "Trash" &&
              (node.systemSlot ?? null) !== null,
          ),
      );
    },
    "Peer did not hydrate the founder organization's provisioned Trash.",
    POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  );
  // Org Manager and background discovery each open the foreign roster's
  // profiles after the roster loads, and background group-name sync reads the
  // initial custom-group policy (which opens its label container once). Under
  // load or while an exclusive drain lease holds back background passes, either
  // can outlast the 500ms quiet window below and land in the mutation budget.
  const { customGroupIds, profileDocumentIds } = readFounderOrganizationTargets(
    {
      organizationId: input.founderOrganizationId,
      peerAuthorization: input.peerAuthorization,
    },
  );
  expect(profileDocumentIds).toHaveLength(2);
  expect(customGroupIds).toHaveLength(1);
  await waitForCondition(
    () =>
      profileDocumentIds.every((documentId) =>
        hasPeerPulledDocument(input.peerAuthorization, documentId),
      ),
    "Peer did not pull the founder organization's roster profiles.",
    POST_SHARE_SYNC_SETTLE_TIMEOUT_MS,
  );
  for (const customGroupId of customGroupIds) {
    await waitForPeerGetRequest({
      failureMessage:
        "Peer Org Manager did not read the custom group's initial policy.",
      path: `/principals/group/${customGroupId}/policy`,
      peerAuthorization: input.peerAuthorization,
      requireOkStatus: true,
      startIndex: switchRequestStartIndex,
    });
  }
  await waitForNetworkQuietWindow();
}

async function addPeerToSelectedGroup(
  pane: HTMLElement,
  peerUserId: string,
  onBeforeAdd: () => void,
) {
  const userIdInput = within(pane).getByLabelText(
    "Roster user or identity link",
  );
  invariant(
    userIdInput instanceof HTMLInputElement,
    "Expected group user id input.",
  );
  const addButton = within(pane).getByRole("button", { name: "Add" });
  invariant(addButton instanceof HTMLButtonElement, "Expected add button.");
  const peerIdentityLink = await createPeerIdentityLink(peerUserId);
  await interact(() => {
    fireEvent.change(userIdInput, { target: { value: peerIdentityLink } });
  });
  await waitFor(() => {
    expect(addButton.disabled).toBe(false);
  });
  onBeforeAdd();
  await interact(() => {
    fireEvent.click(addButton);
  });
  await waitFor(
    () => {
      expect(userIdInput.value).toBe("");
    },
    { timeout: GROUP_MUTATION_TIMEOUT_MS },
  );
  await waitFor(
    () => {
      expect(
        Array.from(
          pane.querySelectorAll(".org-manager-member-row [title]"),
        ).some((element) => element.getAttribute("title") === peerUserId),
      ).toBe(true);
    },
    { timeout: GROUP_MUTATION_TIMEOUT_MS },
  );
}

afterEach(async () => {
  cleanup();
  globalThis.localStorage.clear();
  await resetMockServer();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "an active peer Org Manager reconciles an ungranted group mutation without container fanout",
  async () => {
    useTestApiAppHandlers();
    const trees = new Map<PaneSide, ContainerContentsStore>();
    const view = renderDualPane({
      children: <ContainerTreeProbe trees={trees} />,
    });
    const founderPane = getPaneRoot(view, "left");
    const peerPane = getPaneRoot(view, "right");

    await waitForDualPaneProvisioning(founderPane, peerPane);
    // The peer's late upload of its own contact would count as a fanout.
    await waitForPersonalBootstrap(2);

    const peerUserId = getPaneUserId(peerPane);
    const founderSession = readAuthenticatedSession(getPaneUserId(founderPane));
    const peerSession = readAuthenticatedSession(peerUserId);

    // Establish the peer as an active roster member and admin so its access to
    // the founder org stays stable throughout the measured custom-group change.
    // The custom group has no container grants, which makes any peer container
    // or document request in the measured slice an organization-hint fanout.
    await importPeerIntoRoster(founderPane, peerUserId);
    await addPeerToAdminsGroup(founderPane, peerUserId);
    await createOrganizationGroup(founderPane, "Realtime Budget Observers");
    await switchMountedOrgManagerToForeignOrganization({
      founderOrganizationId: founderSession.organizationId,
      trees,
      pane: peerPane,
      peerAuthorization: peerSession.authorization,
    });

    let mutationRequestStartIndex = listProxiedApiRequests().length;
    const getDroppedShareNotificationCount = dropNextMswServerEventWhere(
      (event) =>
        Reflect.get(event, "type") === "shared_with_you" &&
        Reflect.get(event, "userId") === peerUserId,
    );
    await addPeerToSelectedGroup(founderPane, peerUserId, () => {
      mutationRequestStartIndex = listProxiedApiRequests().length;
    });

    const committedGroupPath = listProxiedApiRequests()
      .slice(mutationRequestStartIndex)
      .find(
        (request) =>
          request.method === "PUT" &&
          requestPath(request.url).endsWith("/policy-commit"),
      );
    const groupId =
      committedGroupPath && requestPath(committedGroupPath.url).split("/")[4];
    invariant(groupId, "Expected the committed custom group id.");
    // Wait for the active peer to reconcile the committed group before
    // enforcing the quiet window; checking a short network-idle window first
    // can return before realtime delivery starts the peer's read-model fetch.
    await waitForPeerGetRequest({
      failureMessage:
        "Peer Org Manager did not reconcile the committed custom group policy.",
      path: `/principals/group/${groupId}/policy`,
      peerAuthorization: peerSession.authorization,
      requireOkStatus: true,
      startIndex: mutationRequestStartIndex,
    });
    await waitForNetworkQuietWindow();

    const peerMutationRequests = listProxiedApiRequests()
      .slice(mutationRequestStartIndex)
      .filter((request) => request.authorization === peerSession.authorization);
    const commit: unknown = JSON.parse(committedGroupPath.requestBody ?? "");
    invariant(
      isCommitOrganizationGroupPolicyRequest(commit),
      "Expected the signed group commit.",
    );
    const adminGroupId =
      commit.groupPolicy.state.externalAuthority?.principalId;
    invariant(adminGroupId, "Expected the signed Admins authority citation.");
    const peerReadModelRequests = peerMutationRequests.filter(
      (request) =>
        request.method === "GET" &&
        requestPath(request.url) ===
          `/organizations/${founderSession.organizationId}/read-model`,
    );
    const peerContainerOrDocumentRequests = peerMutationRequests.filter(
      (request) => isContainerOrDocumentRequest(request.url),
    );
    expect(getDroppedShareNotificationCount()).toBe(0);
    // Label and metadata-root verification share the cached signed organization
    // keyring and only fetch the new read-model delta, the organization's policy,
    // which says who may sign for the group, and the committed group head.
    expect(
      peerMutationRequests.map(
        (request) => `${request.method} ${requestPath(request.url)}`,
      ),
    ).toEqual([
      `GET /organizations/${founderSession.organizationId}/read-model`,
      `GET /principals/organization/${founderSession.organizationId}/policy`,
      `GET /principals/group/${groupId}/policy`,
    ]);
    // The unchanged Admins head is already a completed local stage.
    expect(
      peerMutationRequests.some(
        (request) =>
          requestPath(request.url) ===
          `/principals/group/${adminGroupId}/policy`,
      ),
    ).toBe(false);
    expect(peerReadModelRequests).toHaveLength(1);
    expect(
      peerContainerOrDocumentRequests.map(
        (request) => `${request.method} ${request.url}`,
      ),
    ).toEqual([]);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
