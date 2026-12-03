import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  type DocumentList,
  getRosterProfileDocumentLocalId,
  type OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { useExplorerAttributionUserLabels } from "./useExplorerAttributionUserLabels";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const PROFILE_USER_ID = "00000000-0000-4000-8000-000000000002";
const PROFILE_ID = "00000000-0000-4000-8000-000000000003";
const OTHER_PROFILE_ID = "00000000-0000-4000-8000-000000000004";

afterEach(() => cleanup());

function projection(profileDocumentId: string): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId: ORGANIZATION_ID,
      profileDocumentId: null,
      users: [
        {
          createdAt: "2026-05-20T12:00:00.000Z",
          disabledAt: null,
          disabledByUserId: null,
          twoFactorRequired: false,
          encapsulationKeyFingerprint: "encapsulation-fingerprint",
          isPersonalOrganizationOwner: false,
          isSelf: false,
          joinedAt: "2026-05-20T12:00:00.000Z",
          leaveRequest: null,
          profileDocumentId,
          signingKeyFingerprint: "signing-fingerprint",
          status: "active",
          updatedAt: "2026-05-20T12:00:00.000Z",
          userId: PROFILE_USER_ID,
        },
      ],
    },
    groups: [],
    memberGroupId: "members-group-id",
    readModelCursor: "cursor-1",
  };
}

function profileDocumentList(title: string): DocumentList {
  return {
    rows: [
      {
        containerId: "local-profile-container",
        documentId: PROFILE_ID,
        documentKind: "contact",
        id: getRosterProfileDocumentLocalId({
          organizationId: ORGANIZATION_ID,
          userId: PROFILE_USER_ID,
        }),
        title,
        updatedAt: "2026-05-20T12:00:00.000Z",
      },
    ],
    totalCount: 1,
  };
}

// Opening History or Document Info reads the roster this device holds, then
// the reconciled one arrives. Dropping the names in between showed every
// writer as a key id for as long as the second read took.
test("names read for the local roster stay while the reconciled roster binds the same profiles", async () => {
  // The first read answers at once; the read after the handoff is held open.
  const held = Promise.withResolvers<DocumentList>();
  const list = mock(() =>
    list.mock.calls.length === 1
      ? Promise.resolve(profileDocumentList("Profile User"))
      : held.promise,
  );
  const tearleads = {
    documents: { list, subscribe: () => () => undefined },
    logError: mock(() => undefined),
    organizations: {
      loadDirectoryAndGroups: () => Promise.resolve(null),
      loadLocalDirectoryAndGroups: () =>
        Promise.resolve(projection(PROFILE_ID)),
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;
  const useTearleadsSpy = spyOn(
    TearleadsProvider,
    "useTearleads",
  ).mockImplementation(() => tearleads);
  const appData = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: ORGANIZATION_ID,
      userId: "viewer-user-id",
    },
    infra: { dbStatus: "ready" },
    state: { domainScope: {} },
  } as unknown as RuntimeSnapshot;

  try {
    const view = renderHook(
      (props: {
        projection: OrganizationDirectoryAndGroups | null;
        revision: number;
      }) =>
        useExplorerAttributionUserLabels({
          appData,
          enabled: true,
          readModelProjection: props.projection,
          readModelRevision: props.revision,
        }),
      {
        initialProps: {
          projection: null as OrganizationDirectoryAndGroups | null,
          revision: 0,
        },
      },
    );
    await waitFor(() =>
      expect(view.result.current(PROFILE_USER_ID)).toBe("Profile User"),
    );

    // The reconciled roster binds the same profile: the name stays on screen
    // from the first render, and while its own read is still in flight.
    view.rerender({ projection: projection(PROFILE_ID), revision: 1 });
    expect(view.result.current(PROFILE_USER_ID)).toBe("Profile User");
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(view.result.current(PROFILE_USER_ID)).toBe("Profile User");
    held.resolve(profileDocumentList("Renamed User"));
    await waitFor(() =>
      expect(view.result.current(PROFILE_USER_ID)).toBe("Renamed User"),
    );

    // A roster that binds another profile still drops the name at once.
    view.rerender({ projection: projection(OTHER_PROFILE_ID), revision: 2 });
    expect(view.result.current(PROFILE_USER_ID)).toBeNull();
  } finally {
    useTearleadsSpy.mockRestore();
  }
});
