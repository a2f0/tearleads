import "../../../../test/helpers/msw/server";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type {
  PendingBlobDeletionsPage,
  RootRequestOutcome,
  Tearleads,
} from "@tearleads/client-sdk";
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
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
} from "../../../../test/helpers/identityManagerTestRuntime";
import { withOrgManagerRoute } from "../../../../test/helpers/org-manager/orgManagerRoute";
import { DATA_USAGE_LABELS } from "../../shared/dataUsageLabels";
import { OrgManagerUsageView } from "./OrgManagerUsageView";

const RoutedUsageView = withOrgManagerRoute(OrgManagerUsageView, {
  tab: "synced",
  view: "usage",
});

const hostConfig = createIdentityManagerHostConfig();
afterEach(cleanupIdentityManagerTestEnvironment);

function makePage(
  blobId: string,
  nextAfterId: string | null = null,
): RootRequestOutcome<PendingBlobDeletionsPage> {
  return {
    ok: true as const,
    data: {
      blobs: [
        {
          blobId,
          organizationId: "organization-a",
          byteLength: 4096,
          status: "eligible" as const,
          dereferencedAt: "2026-11-12T10:00:00.000Z",
          eligibleAfter: "2026-11-13T10:00:00.000Z",
          reclaimAttemptedAt: null,
          prunedAt: null,
          objectDeleteAttemptedAt: null,
        },
      ],
      nextAfterId,
    },
  };
}

const ADMIN_PENDING_PAGE = makePage("private-pending-blob");
const MEMBER_PENDING_PAGE_1 = makePage("member-pending-blob-1", "m1/next-page");
const MEMBER_PENDING_PAGE_2 = makePage("member-pending-blob-2", null);

test("non-admin members read the scoped queue, paginate, and distinguish empty from denied", async () => {
  const sdkRef: { current: Tearleads | null } = { current: null };
  const view = render(
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        sdkRef.current = sdk;
      }}
    >
      <RoutedUsageView
        canSync={true}
        dataUsage={null}
        isOrgAdmin={false}
        organizationId="organization-a"
        pending={false}
        userId="user-alice"
      />
    </IdentityManagerTestRuntime>,
  );
  const pendingTab = { name: DATA_USAGE_LABELS.usagePendingDeletionTab };
  expect(view.getByRole("tab", pendingTab)).toBeTruthy();
  await waitFor(() => expect(sdkRef.current).toBeTruthy());
  const sdk = sdkRef.current;
  if (!sdk) throw new Error("Expected the real SDK runtime");

  const adminRequest = spyOn(
    sdk.organizations,
    "listPendingBlobDeletions",
  ).mockResolvedValue(ADMIN_PENDING_PAGE);
  let mode: "paged" | "empty" | "denied" = "paged";
  const memberRequest = spyOn(
    sdk.organizations,
    "listAccessiblePendingBlobDeletions",
  ).mockImplementation(async (_orgId, query) => {
    if (mode === "empty")
      return { ok: true, data: { blobs: [], nextAfterId: null } };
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
    expect(memberRequest).toHaveBeenLastCalledWith("organization-a", {
      cursor: "m1/next-page",
      limit: 50,
    });

    // Authorized empty subset shows the member empty state, not an error.
    mode = "empty";
    view.rerender(
      <IdentityManagerTestRuntime
        hostConfig={hostConfig}
        onTearleadsReady={(readySdk) => {
          sdkRef.current = readySdk;
        }}
      >
        <RoutedUsageView
          canSync={true}
          dataUsage={null}
          isOrgAdmin={false}
          organizationId="organization-b"
          pending={false}
          userId="user-alice"
        />
      </IdentityManagerTestRuntime>,
    );
    await view.findByText("No accessible blobs are pending deletion.");
    expect(view.queryByText("Organization access denied")).toBeNull();

    // Denied request displays an error instead of the empty table.
    mode = "denied";
    view.rerender(
      <IdentityManagerTestRuntime
        hostConfig={hostConfig}
        onTearleadsReady={(readySdk) => {
          sdkRef.current = readySdk;
        }}
      >
        <RoutedUsageView
          canSync={true}
          dataUsage={null}
          isOrgAdmin={false}
          organizationId="organization-c"
          pending={false}
          userId="user-alice"
        />
      </IdentityManagerTestRuntime>,
    );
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
  const sdkRef: { current: Tearleads | null } = { current: null };
  const content = (props: {
    isOrgAdmin: boolean;
    organizationId: string;
    userId: string;
  }) => (
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        sdkRef.current = sdk;
      }}
    >
      <RoutedUsageView
        canSync={true}
        dataUsage={null}
        isOrgAdmin={props.isOrgAdmin}
        organizationId={props.organizationId}
        pending={false}
        userId={props.userId}
      />
    </IdentityManagerTestRuntime>
  );

  const view = render(
    content({
      isOrgAdmin: true,
      organizationId: "organization-a",
      userId: "user-admin",
    }),
  );
  await waitFor(() => expect(sdkRef.current).toBeTruthy());
  const sdk = sdkRef.current;
  if (!sdk) throw new Error("Expected the real SDK runtime");

  const staleIdentityReply =
    Promise.withResolvers<RootRequestOutcome<PendingBlobDeletionsPage>>();
  const adminRequest = spyOn(
    sdk.organizations,
    "listPendingBlobDeletions",
  ).mockResolvedValue(ADMIN_PENDING_PAGE);
  let callCount = 0;
  const memberRequest = spyOn(
    sdk.organizations,
    "listAccessiblePendingBlobDeletions",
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

    // Demoting admin -> member immediately removes admin-only rows and loads scoped view.
    view.rerender(
      content({
        isOrgAdmin: false,
        organizationId: "organization-a",
        userId: "user-admin",
      }),
    );
    expect(view.queryByText("private-pending-blob")).toBeNull();
    await view.findByText("member-pending-blob-1");

    // Switching organization starts a slow request; switching identity before it
    // lands must drop the stale reply and show only the new identity's data.
    view.rerender(
      content({
        isOrgAdmin: false,
        organizationId: "organization-b",
        userId: "user-admin",
      }),
    );
    await view.findByText("Loading pending deletions...");
    view.rerender(
      content({
        isOrgAdmin: false,
        organizationId: "organization-b",
        userId: "user-bob",
      }),
    );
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
  const sdkRef: { current: Tearleads | null } = { current: null };
  const orgManagerRefresh = mock();
  function OrgManagerRefresh() {
    useWindowRefreshMenuItem({ onRefresh: orgManagerRefresh });
    return null;
  }
  const content = (isOrgAdmin: boolean) => (
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        sdkRef.current = sdk;
      }}
    >
      <WindowMenuProvider>
        <WindowToolBar />
        <OrgManagerRefresh />
        <RoutedUsageView
          canSync={true}
          dataUsage={null}
          isOrgAdmin={isOrgAdmin}
          organizationId="organization-a"
          pending={false}
          userId="user-member"
        />
      </WindowMenuProvider>
    </IdentityManagerTestRuntime>
  );
  const view = render(content(false));
  await waitFor(() => expect(sdkRef.current).toBeTruthy());
  const sdk = sdkRef.current;
  if (!sdk) throw new Error("Expected the real SDK runtime");
  const request = spyOn(
    sdk.organizations,
    "listAccessiblePendingBlobDeletions",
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
