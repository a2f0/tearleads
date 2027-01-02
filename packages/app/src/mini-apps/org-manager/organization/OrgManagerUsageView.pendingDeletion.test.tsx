import "../../../../test/helpers/msw/server";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type {
  PendingBlobDeletionsPage,
  RootRequestOutcome,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import {
  useWindowRefreshMenuItem,
  WindowMenuProvider,
  WindowToolBar,
} from "@tearleads/windowing";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { createMockEngineClient } from "../../../../test/helpers/engine/mockEngineClient";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
} from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { withOrgManagerRoute } from "../../../../test/helpers/org-manager/orgManagerRoute";
import * as IdentityEngine from "../../../providers/engine/useIdentityEngineClient";
import { DATA_USAGE_LABELS } from "../../shared/dataUsageLabels";
import { OrgManagerUsageView } from "./OrgManagerUsageView";

const RoutedUsageView = withOrgManagerRoute(OrgManagerUsageView, {
  tab: "synced",
  view: "usage",
});

const hostConfig = createIdentityManagerHostConfig();
afterEach(() => {
  mock.restore();
  return cleanupIdentityManagerTestEnvironment();
});

function makePage(
  blobId: string,
  nextAfterId: string | null = null,
  status: "eligible" | "deletion-pending" = "eligible",
): RootRequestOutcome<PendingBlobDeletionsPage> {
  return {
    ok: true as const,
    data: {
      blobs: [
        {
          blobId,
          organizationId: "organization-a",
          byteLength: 4096,
          status,
          dereferencedAt:
            status === "deletion-pending" ? null : "2026-11-12T10:00:00.000Z",
          eligibleAfter:
            status === "deletion-pending" ? null : "2026-11-13T10:00:00.000Z",
          reclaimAttemptedAt: null,
          prunedAt:
            status === "deletion-pending" ? "2026-11-14T10:00:00.000Z" : null,
          objectDeleteAttemptedAt: null,
        },
      ],
      nextAfterId,
    },
  };
}

const ADMIN_PENDING_PAGE = makePage("private-pending-blob");
const MEMBER_PENDING_PAGE_1 = makePage("member-pending-blob-1", "m1/next-page");
const MEMBER_PENDING_PAGE_2 = makePage(
  "member-pending-blob-2",
  null,
  "deletion-pending",
);

interface UsageScopeProps {
  readonly isOrgAdmin: boolean | null;
  readonly organizationId: string;
  readonly userId: string | null;
}

async function mountPendingUsage(
  initial: UsageScopeProps,
  options?: { readonly orgManagerRefresh?: () => void },
) {
  spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    createMockEngineClient().client,
  );
  let sdkReady = false;
  function OrgManagerRefresh() {
    useWindowRefreshMenuItem({
      onRefresh: options?.orgManagerRefresh ?? (() => {}),
    });
    return null;
  }
  const tree = (props: UsageScopeProps) => {
    const usage = (
      <RoutedUsageView
        canSync={true}
        dataUsage={null}
        isOrgAdmin={props.isOrgAdmin}
        organizationId={props.organizationId}
        pending={false}
        userId={props.userId}
      />
    );
    return (
      <IdentityManagerTestRuntime
        hostConfig={hostConfig}
        onTearleadsReady={() => {
          sdkReady = true;
        }}
      >
        {options?.orgManagerRefresh ? (
          <WindowMenuProvider>
            <WindowToolBar />
            <OrgManagerRefresh />
            {usage}
          </WindowMenuProvider>
        ) : (
          usage
        )}
      </IdentityManagerTestRuntime>
    );
  };
  const view = render(tree(initial));
  await waitFor(() => expect(sdkReady).toBe(true));
  return {
    rerenderScope: (next: UsageScopeProps) => view.rerender(tree(next)),
    view,
  };
}

test("non-admin members read the scoped queue, paginate, and distinguish empty from denied", async () => {
  const { rerenderScope, view } = await mountPendingUsage({
    isOrgAdmin: false,
    organizationId: "organization-a",
    userId: "user-alice",
  });
  const pendingTab = { name: DATA_USAGE_LABELS.usagePendingDeletionTab };
  expect(view.getByRole("tab", pendingTab)).toBeTruthy();

  const adminRequest = spyOn(
    engineWorkflows,
    "listEnginePendingBlobDeletions",
  ).mockResolvedValue(ADMIN_PENDING_PAGE);
  let mode: "paged" | "empty" | "denied" = "paged";
  const memberRequest = spyOn(
    engineWorkflows,
    "listEngineAccessiblePendingBlobDeletions",
  ).mockImplementation(async (_client, _orgId, query) => {
    if (mode === "empty") {
      return { ok: true, data: { blobs: [], nextAfterId: null } };
    }
    if (mode === "denied") {
      return { ok: false, status: 403, message: "Organization access denied" };
    }
    return query?.cursor ? MEMBER_PENDING_PAGE_2 : MEMBER_PENDING_PAGE_1;
  });

  try {
    fireEvent.click(view.getByRole("tab", pendingTab));
    await view.findByText("member-pending-blob-1");
    expect(adminRequest).not.toHaveBeenCalled();
    expect(view.queryByText("private-pending-blob")).toBeNull();
    expect(view.getByText("4.0 KB")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Load more" }));
    await view.findByText("member-pending-blob-2");
    expect(view.getByText("Object deletion pending")).toBeTruthy();
    expect(view.getByText("Live state pruned")).toBeTruthy();
    expect(memberRequest).toHaveBeenLastCalledWith(
      expect.anything(),
      "organization-a",
      { cursor: "m1/next-page", limit: 50 },
      expect.anything(),
    );

    mode = "empty";
    rerenderScope({
      isOrgAdmin: false,
      organizationId: "organization-b",
      userId: "user-alice",
    });
    await view.findByText("No accessible blobs are pending deletion.");
    expect(view.queryByText("Organization access denied")).toBeNull();

    mode = "denied";
    rerenderScope({
      isOrgAdmin: false,
      organizationId: "organization-c",
      userId: "user-alice",
    });
    await view.findByText("Organization access denied");
    expect(
      view.queryByText("No accessible blobs are pending deletion."),
    ).toBeNull();
  } finally {
    adminRequest.mockRestore();
    memberRequest.mockRestore();
  }
});

test("role demotion, organization switch and identity switch clear rows and suppress stale replies", async () => {
  const { rerenderScope, view } = await mountPendingUsage({
    isOrgAdmin: true,
    organizationId: "organization-a",
    userId: "user-admin",
  });
  const staleIdentityReply =
    Promise.withResolvers<RootRequestOutcome<PendingBlobDeletionsPage>>();
  const adminRequest = spyOn(
    engineWorkflows,
    "listEnginePendingBlobDeletions",
  ).mockResolvedValue(ADMIN_PENDING_PAGE);
  let callCount = 0;
  const memberRequest = spyOn(
    engineWorkflows,
    "listEngineAccessiblePendingBlobDeletions",
  ).mockImplementation(() => {
    callCount += 1;
    if (callCount === 1) return Promise.resolve(MEMBER_PENDING_PAGE_1);
    if (callCount === 2) return staleIdentityReply.promise;
    return Promise.resolve(MEMBER_PENDING_PAGE_2);
  });

  try {
    fireEvent.click(
      view.getByRole("tab", {
        name: DATA_USAGE_LABELS.usagePendingDeletionTab,
      }),
    );
    await view.findByText("private-pending-blob");

    rerenderScope({
      isOrgAdmin: false,
      organizationId: "organization-a",
      userId: "user-admin",
    });
    expect(view.queryByText("private-pending-blob")).toBeNull();
    await view.findByText("member-pending-blob-1");

    rerenderScope({
      isOrgAdmin: false,
      organizationId: "organization-b",
      userId: "user-admin",
    });
    await view.findByText("Loading pending deletions...");
    rerenderScope({
      isOrgAdmin: false,
      organizationId: "organization-b",
      userId: "user-bob",
    });
    await view.findByText("member-pending-blob-2");
    await act(async () =>
      staleIdentityReply.resolve(makePage("stale-previous-identity-blob")),
    );
    expect(view.queryByText("stale-previous-identity-blob")).toBeNull();
    expect(view.getByText("member-pending-blob-2")).toBeTruthy();
  } finally {
    adminRequest.mockRestore();
    memberRequest.mockRestore();
  }
});

test("the pending deletion tab takes the window Refresh over from Org Manager's own", async () => {
  const orgManagerRefresh = mock();
  const { view } = await mountPendingUsage(
    {
      isOrgAdmin: false,
      organizationId: "organization-a",
      userId: "user-member",
    },
    { orgManagerRefresh },
  );
  const request = spyOn(
    engineWorkflows,
    "listEngineAccessiblePendingBlobDeletions",
  ).mockResolvedValue(MEMBER_PENDING_PAGE_1);
  const clickRefresh = async () =>
    fireEvent.click(
      await within(view.getByRole("toolbar")).findByRole("button", {
        name: "Refresh",
      }),
    );
  try {
    fireEvent.click(
      view.getByRole("tab", {
        name: DATA_USAGE_LABELS.usagePendingDeletionTab,
      }),
    );
    await view.findByText("member-pending-blob-1");
    expect(request).toHaveBeenCalledTimes(1);
    await clickRefresh();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(orgManagerRefresh).not.toHaveBeenCalled();

    fireEvent.click(
      view.getByRole("tab", { name: DATA_USAGE_LABELS.usageSyncedTab }),
    );
    await clickRefresh();
    expect(orgManagerRefresh).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
  }
});

test("waits for role resolution before querying so admins do not flash the member scope", async () => {
  const { rerenderScope, view } = await mountPendingUsage({
    isOrgAdmin: null,
    organizationId: "organization-a",
    userId: "user-admin",
  });
  const adminRequest = spyOn(
    engineWorkflows,
    "listEnginePendingBlobDeletions",
  ).mockResolvedValue(ADMIN_PENDING_PAGE);
  const memberRequest = spyOn(
    engineWorkflows,
    "listEngineAccessiblePendingBlobDeletions",
  ).mockResolvedValue(MEMBER_PENDING_PAGE_1);
  try {
    fireEvent.click(
      view.getByRole("tab", {
        name: DATA_USAGE_LABELS.usagePendingDeletionTab,
      }),
    );
    await view.findByText("Loading pending deletions...");
    expect(adminRequest).not.toHaveBeenCalled();
    expect(memberRequest).not.toHaveBeenCalled();

    rerenderScope({
      isOrgAdmin: true,
      organizationId: "organization-a",
      userId: "user-admin",
    });
    await view.findByText("private-pending-blob");
    expect(adminRequest).toHaveBeenCalledTimes(1);
    expect(memberRequest).not.toHaveBeenCalled();
  } finally {
    adminRequest.mockRestore();
    memberRequest.mockRestore();
  }
});
