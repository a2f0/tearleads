import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  createEngineClient,
  type DocumentCalendarCategory,
  type EngineClient,
  type EngineTransport,
} from "@tearleads/client-sdk";
import { refreshEngineUserOrganizations } from "@tearleads/client-sdk/engine-workflows";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
} from "../../../test/helpers/engineIntegrationHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import { useCalendarDataQuery } from "../../mini-apps/calendar/hooks/useCalendarQuery";
import type { CalendarQueryState } from "../../mini-apps/calendar/model/calendarQueryMachine";
import {
  type OrganizationSyncChoices,
  useOrganizationSyncChoices,
} from "../../mini-apps/shared-with-me/hooks/useOrganizationSyncChoices";
import {
  type RecoverySummaryReadState,
  useRecoverySummary,
} from "../../stores/sync-queues/useRecoverySummary";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import * as Runtime from "../sdk/TearleadsProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";

const restorers: Array<() => void> = [];
const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EVENT_CATEGORIES: ReadonlyArray<DocumentCalendarCategory> = ["event"];

afterEach(() => {
  cleanup();
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
});

function renderWithOpenEngine(
  client: EngineClient,
  children: ReactNode,
): {
  readonly openEngine: () => Promise<void>;
  readonly rerenderWith: (next: ReactNode) => void;
  readonly unmount: () => void;
} {
  let host: EngineHostContextValue | null = null;
  let currentChildren = children;
  let mounted = false;
  function HostCapture() {
    host = useOptionalEngineHost();
    return null;
  }
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createEngineClient: async () => client,
    wsUrl: "wss://api.example.test/events",
  });
  const wrap = (node: ReactNode, showChildren: boolean) => (
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <HostCapture />
        {showChildren ? node : null}
      </EngineProvider>
    </AppHostConfigProvider>
  );
  const view = render(wrap(children, false));
  return {
    openEngine: async () => {
      await act(async () => {
        await host?.open({
          dbName: "hooks-integration-test",
          key: "k",
          persistence: "memory",
          scopeKey: "scope-1",
        });
      });
      mounted = true;
      view.rerender(wrap(currentChildren, true));
    },
    rerenderWith: (next) => {
      currentChildren = next;
      view.rerender(wrap(next, mounted));
    },
    unmount: () => view.unmount(),
  };
}

test("useCalendarDataQuery resets detailed engine state immediately on org switch and containersReady=false", async () => {
  let releaseSecondQuery: (() => void) | null = null;
  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (command.method === "getSliceSnapshot") {
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: 1,
            slice: "calendar",
            state: {
              endDate: "2026-06-30",
              items: [],
              startDate: "2026-06-01",
            },
          },
        };
      }
      if (command.method === "listCalendarSources") {
        return {
          kind: "calendarSources",
          result: { sources: [], unhydratedDocumentCount: 0 },
        };
      }
      if (command.method === "queryCalendarDetailed") {
        const org = command.options.currentOrganizationId ?? "org-1";
        if (org === "org-2") {
          await new Promise<void>((resolve) => {
            releaseSecondQuery = resolve;
          });
        }
        return {
          kind: "calendarDetailed",
          result: {
            items: [
              {
                allDay: true,
                category: "event",
                endDate: "2026-06-10",
                endTime: null,
                itemKey: `${org}-item`,
                localId: `${org}-doc`,
                location: "",
                startDate: "2026-06-10",
                startTime: null,
                title: `${org} Event`,
              },
            ],
            sources: [],
            unhydratedDocumentCount: 0,
          },
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents() {
      return () => undefined;
    },
  };

  const tearleads = await createTestTearleads();
  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue(tearleads);
  const rtSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { dbStatus: "ready" },
    util: { logError: () => undefined },
  } as unknown as Runtime.RuntimeSnapshot);
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => rtSpy.mockRestore(),
    () => tearleads.dispose(),
  );

  const client = createEngineClient(transport);
  const scope = createDomainScope();
  let state: CalendarQueryState | null = null;
  function Probe({
    containersReady,
    orgId,
  }: {
    readonly containersReady: boolean;
    readonly orgId: string;
  }) {
    state = useCalendarDataQuery({
      categories: EVENT_CATEGORIES,
      containersReady,
      currentOrganizationId: orgId,
      domainScope: scope,
      rangeEnd: "2026-06-30",
      rangeStart: "2026-06-01",
      refreshRevision: 0,
      trashContainerIds: EMPTY_STRINGS,
      visibleForeignSystemContainerNames: EMPTY_STRINGS,
      visibleSystemSlotList: EMPTY_STRINGS,
    });
    return null;
  }

  const mounted = renderWithOpenEngine(
    client,
    <Probe containersReady orgId="org-1" />,
  );
  await mounted.openEngine();

  await waitFor(() => {
    expect(state?.status).toBe("ready");
    expect(state?.items.map((i) => i.title)).toEqual(["org-1 Event"]);
  });

  // Switch org while org-2 query is still pending: org-1 items MUST clear immediately.
  mounted.rerenderWith(<Probe containersReady orgId="org-2" />);
  await waitFor(() => {
    expect(state?.status).toBe("loading");
    expect(state?.items).toEqual([]);
  });

  act(() => {
    releaseSecondQuery?.();
  });
  await waitFor(() => {
    expect(state?.status).toBe("ready");
    expect(state?.items.map((i) => i.title)).toEqual(["org-2 Event"]);
  });

  // containersReady=false clears immediately.
  mounted.rerenderWith(<Probe containersReady={false} orgId="org-2" />);
  await waitFor(() => {
    expect(state?.status).toBe("loading");
    expect(state?.items).toEqual([]);
  });
  mounted.unmount();
});

test("useRecoverySummary clears engine summary on org switch and useOrganizationSyncChoices surfaces errors and refreshes", async () => {
  let releaseOrg2Recovery: (() => void) | null = null;
  let shouldFailMemberships = true;
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "getSliceSnapshot") {
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: 1,
            slice: "sync-queues",
            state: { intents: [], notices: [], syncStatus: null },
          },
        };
      }
      if (command.method === "listPendingWrites") {
        return {
          kind: "pendingWrites",
          result: {
            heldPlaces: [],
            localIntents: [],
            orphanedDocumentCount: 2,
            orphanedDocumentIds: ["doc-1", "doc-2"],
            pendingAttachments: [],
            queuedUpdates: [],
            retainedRecoveryFolderCount: 1,
            retainedRecoveryFolderIds: ["c-rec"],
            totalCount: 3,
          },
        };
      }
      if (command.method === "listRecoveryFolders") {
        const orgId = command.currentOrganizationId ?? "org-1";
        if (orgId === "org-2") {
          return new Promise((resolve) => {
            releaseOrg2Recovery = () =>
              resolve({ kind: "recoveryFolders", recoveryFolders: [] });
          }) as unknown as ReturnType<
            NonNullable<
              Parameters<typeof createWorkflowTransportHarness>[0]["onCommand"]
            >
          >;
        }
        return {
          kind: "recoveryFolders",
          recoveryFolders: [
            {
              containerId: "c-rec",
              hasStructuralIntent: false,
              icon: null,
              name: "Recovered",
              organizationId: "org-1",
              pendingUpdateCount: 1,
              primaryDocumentId: null,
              revision: "rev-1",
            },
          ],
        };
      }
      if (command.method === "listLocalSyncNotices") {
        return { kind: "localSyncNotices", notices: [] };
      }
      if (command.method === "listLocalIntents") {
        return { intents: [], kind: "localIntents" };
      }
      if (command.method === "listOrgSyncPauses") {
        return {
          kind: "orgSyncPauses",
          pauses: { pausedOrganizationIds: [], resumeResets: {} },
        };
      }
      return { kind: "closed" };
    },
    onWorkflow: (_kind, operation) => {
      if (operation === "listUserOrganizations") {
        if (shouldFailMemberships) {
          return { error: "network down", ok: false, status: 503 };
        }
        return {
          data: {
            memberships: [
              {
                isPersonalOrganizationOwner: true,
                leaveRequestedAt: null,
                organizationId: "org-1",
                syncPaused: false,
              },
            ],
          },
          ok: true,
        };
      }
      return { data: {}, ok: true };
    },
  });

  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const scope = createDomainScope();
  const noopLogError = () => undefined;
  let online = true;
  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue(tearleads);
  const rtSpy = spyOn(Runtime, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        auth: {
          isAuthenticated: true,
          organizationId: "org-1",
          userId: "user-1",
        },
        infra: { dbStatus: "ready" },
        state: { domainScope: scope, online },
        util: { logError: noopLogError },
      }) as unknown as Runtime.RuntimeSnapshot,
  );
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => rtSpy.mockRestore(),
    () => tearleads.dispose(),
  );

  let legacyRecoveryCalls = 0;
  const unusedQueries = {
    getRecoverySummary: async () => {
      legacyRecoveryCalls += 1;
      throw new Error(
        "should not call legacy query when EngineClient serves full recovery",
      );
    },
  } as unknown as Pick<ContainerDocumentQueries, "getRecoverySummary">;

  let recovery: RecoverySummaryReadState | null = null;
  let choices: OrganizationSyncChoices | null = null;
  function Probe({ orgId }: { readonly orgId: string }) {
    // Pass dbReady: true matching TearleadsRuntimeInfraOverlay in rust-engine mode.
    recovery = useRecoverySummary({
      accessibleOrganizationIds: [orgId],
      currentOrganizationId: orgId,
      dbReady: true,
      documentQueries: unusedQueries,
      domainScope: scope,
    });
    choices = useOrganizationSyncChoices();
    return null;
  }

  const mounted = renderWithOpenEngine(harness.client, <Probe orgId="org-1" />);
  await mounted.openEngine();

  await waitFor(() => {
    expect(recovery?.partial).toBe(false);
    expect(recovery?.summary.retainedFolderCount).toBe(1);
    expect(choices?.error).not.toBeNull();
  });
  expect(legacyRecoveryCalls).toBe(0);

  // Switching org clears org-1's full engine recovery summary immediately (falls back to partial).
  mounted.rerenderWith(<Probe orgId="org-2" />);
  await waitFor(() => {
    expect(recovery?.partial).toBe(true);
    expect(recovery?.summary.retainedFolderCount).toBe(0);
  });
  act(() => {
    releaseOrg2Recovery?.();
  });

  // Refreshing memberships via engine updates useOrganizationSyncChoices and clears error.
  shouldFailMemberships = false;
  await act(async () => {
    await refreshEngineUserOrganizations(harness.client);
  });
  await waitFor(() => {
    expect(choices?.error).toBeNull();
    expect(choices?.memberships?.has("org-1")).toBe(true);
  });

  // Going offline transiently must preserve already-loaded memberships.
  online = false;
  mounted.rerenderWith(<Probe orgId="org-2" />);
  await waitFor(() => {
    expect(choices?.memberships?.has("org-1")).toBe(true);
  });
  mounted.unmount();
});
