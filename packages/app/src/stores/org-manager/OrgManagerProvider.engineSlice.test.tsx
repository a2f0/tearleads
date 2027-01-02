import { expect, test } from "bun:test";
import { act, render, waitFor } from "@testing-library/react";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  createSliceSnapshotTransport,
  EngineSliceProviders,
  openMemoryEngineHost,
  stubDeviceFirstContainerContents,
} from "../../../test/helpers/engine/engineSliceTestHarness";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import {
  OrgManagerProvider,
  useOrgManagerActions,
  useOrgManagerEngineSliceState,
} from "./OrgManagerProvider";

const restorers = undoAfterEach();

test("OrgManagerProvider consumes live Rust org-manager slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let pausedOrganizationIds: ReadonlyArray<string> = ["org-paused-1"];
  let memberCount = 1;
  const { invalidate, transport } = createSliceSnapshotTransport(
    "org-manager",
    () => ({
      revision,
      slice: "org-manager",
      state: {
        pausedOrganizationIds,
        readModel: {
          appliedCursor: "cur-1",
          dataUsage: null,
          directoryUsers: Array.from({ length: memberCount }, (_, i) => ({
            createdAt: "2026-01-01T00:00:00Z",
            disabledAt: null,
            disabledByUserId: null,
            displayName: null,
            encapsulationKeyFingerprint: null,
            isPersonalOrganizationOwner: i === 0,
            joinedAt: "2026-01-01T00:00:00Z",
            leaveRequest: null,
            profileDocumentId: null,
            signingKeyFingerprint: `fp-${i}`,
            status: "active",
            twoFactorRequired: false,
            updatedAt: "2026-01-01T00:00:00Z",
            userId: `user-${i}`,
          })),
          grants: [],
          groupMembers: [],
          groups: [],
          organizationId: "org-1",
          paused: pausedOrganizationIds.includes("org-1"),
          requesterIsAdmin: false,
          state: null,
        },
      },
    }),
  );

  stubDeviceFirstContainerContents(
    () => ({ nodes: [], ready: true }),
    restorers,
  );

  const captured: {
    engineSlice: ReturnType<typeof useOrgManagerEngineSliceState>;
    host: EngineHostContextValue | null;
    orgManager: ReturnType<typeof useOrgManagerActions> | null;
  } = {
    engineSlice: null,
    host: null,
    orgManager: null,
  };
  let actionsRenders = 0;

  function ActionsProbe() {
    actionsRenders += 1;
    captured.orgManager = useOrgManagerActions();
    return null;
  }

  function SliceProbe() {
    captured.host = useOptionalEngineHost();
    captured.engineSlice = useOrgManagerEngineSliceState();
    return null;
  }

  const hostConfig = createSliceHostConfig(transport);
  const view = render(
    <EngineSliceProviders hostConfig={hostConfig}>
      <OrgManagerProvider>
        <ActionsProbe />
        <SliceProbe />
      </OrgManagerProvider>
    </EngineSliceProviders>,
  );

  // Without an engine nothing is stored here, and a change is refused.
  expect(captured.engineSlice).toBeNull();
  expect(await captured.orgManager?.loadLocalDirectoryAndGroups()).toBeNull();
  await expect(captured.orgManager?.createGroup("admins")).rejects.toThrow(
    "The local engine is not ready. Try again in a moment.",
  );

  await openMemoryEngineHost(captured.host, "org-manager-slice-test");

  await waitFor(() => {
    expect(captured.engineSlice?.status).toBe("ready");
    expect(captured.engineSlice?.state?.pausedOrganizationIds).toEqual([
      "org-paused-1",
    ]);
    expect(captured.engineSlice?.state?.readModel?.directoryUsers).toHaveLength(
      1,
    );
  });

  // Push invalidation refreshes org-manager slice without re-rendering
  // useOrgManagerActions() consumers.
  const rendersBeforeInvalidation = actionsRenders;
  const actionsBeforeInvalidation = captured.orgManager;
  revision = 2;
  pausedOrganizationIds = [];
  memberCount = 3;
  act(() => {
    invalidate();
  });

  await waitFor(() => {
    expect(captured.engineSlice?.revision).toBe(2);
    expect(captured.engineSlice?.state?.pausedOrganizationIds).toEqual([]);
    expect(captured.engineSlice?.state?.readModel?.directoryUsers).toHaveLength(
      3,
    );
  });
  expect(actionsRenders).toBe(rendersBeforeInvalidation);
  expect(captured.orgManager).toBe(actionsBeforeInvalidation);

  // Closing the Rust engine clears engineSlice seamlessly.
  await closeMemoryEngineHost(captured.host);
  expect(captured.engineSlice).toBeNull();

  view.unmount();
});
