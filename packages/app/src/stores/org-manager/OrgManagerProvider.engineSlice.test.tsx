import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerContentsStore,
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
import * as DeviceFirstProvider from "../device-first/DeviceFirstProvider";
import {
  OrgManagerProvider,
  useOrgManagerActions,
  useOrgManagerEngineSliceState,
} from "./OrgManagerProvider";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("OrgManagerProvider consumes live Rust org-manager slice with push invalidations and falls back when closed", async () => {
  let revision = 1;
  let pausedOrganizationIds: ReadonlyArray<string> = ["org-paused-1"];
  let memberCount = 1;
  let pushHandlers: EngineTransportPushHandlers | null = null;

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "org-manager"
      ) {
        const snapshot: EngineSliceSnapshot<"org-manager"> = {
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
            resumeResets: {},
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

  const legacyStore = {
    getSnapshot: () => ({ nodes: [], ready: true }),
    subscribe: () => () => undefined,
  } as unknown as ContainerContentsStore;

  const deviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockReturnValue({
    containerStore: legacyStore,
    documentIndexes: {} as never,
    reconciler: {} as never,
    runtime: {} as never,
    view: {} as never,
  });
  restorers.push(() => deviceFirstSpy.mockRestore());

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

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <OrgManagerProvider>
                  <ActionsProbe />
                  <SliceProbe />
                </OrgManagerProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode: engineSlice is null, org actions remain bound.
  expect(captured.engineSlice).toBeNull();
  expect(typeof captured.orgManager?.createGroup).toBe("function");

  await act(async () => {
    await captured.host?.open({
      dbName: "org-manager-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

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
    pushHandlers?.onInvalidateSlices?.(["org-manager"]);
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
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.engineSlice).toBeNull();

  view.unmount();
});
