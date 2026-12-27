import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  createDomainScope,
  createEngineClient,
  type DocumentCalendarCategory,
  type EngineSliceSnapshot,
  type EngineSliceStateMap,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createHostConfigForTest } from "../../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../../providers/engine/EngineProvider";
import { AppHostConfigProvider } from "../../../providers/host/AppHostConfigProvider";
import * as Runtime from "../../../providers/sdk/TearleadsProvider";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import { useCalendarDataQuery } from "./useCalendarQuery";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

test("useCalendarDataQuery consumes live Rust calendar slice with push invalidations and falls back to legacy SQLite when closed", async () => {
  let revision = 1;
  let items: EngineSliceStateMap["calendar"]["items"] = [
    {
      allDay: false,
      category: "event",
      endDate: "2026-06-15",
      endTime: "10:00",
      itemKey: "ev-1",
      localId: "cal-1",
      location: "Room A",
      startDate: "2026-06-15",
      startTime: "09:00",
      title: "Architecture Review",
    },
    {
      allDay: true,
      category: "birthday",
      endDate: "2026-06-20",
      endTime: null,
      itemKey: "bday-1",
      localId: "contact-1",
      location: "",
      startDate: "2026-06-20",
      startTime: null,
      title: "Ada Birthday",
    },
  ];
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedRanges: Array<{
    readonly endDate?: string | undefined;
    readonly startDate?: string | undefined;
  }> = [];

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "calendar"
      ) {
        requestedRanges.push({
          endDate: command.params?.endDate,
          startDate: command.params?.startDate,
        });
        const snapshot: EngineSliceSnapshot<"calendar"> = {
          revision,
          slice: "calendar",
          state: {
            endDate: command.params?.endDate ?? "2026-06-30",
            items,
            startDate: command.params?.startDate ?? "2026-06-01",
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

  const queryCalendarItems = mock(async () => ({
    items: [
      {
        allDay: true,
        calendarColor: null,
        canWrite: true,
        category: "event" as const,
        containerId: "root",
        documentId: null,
        documentKind: "calendar",
        documentTitle: "Legacy Calendar",
        endDate: "2026-06-05",
        endTime: null,
        exdates: [],
        itemKey: "legacy-ev",
        localId: "legacy-cal",
        location: "",
        notes: "",
        repeat: "" as const,
        repeatInterval: 1,
        repeatUntil: null,
        rowId: null,
        startDate: "2026-06-05",
        startTime: null,
        timeZone: null,
        title: "Legacy Event",
        updatedAt: "2026-06-01T00:00:00Z",
      },
    ],
    unhydratedDocumentCount: 0,
  }));
  const listCalendarSources = mock(async () => ({
    sources: [],
    unhydratedDocumentCount: 0,
  }));

  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue({
    containerContents: {
      listCalendarSources,
      queryCalendarItems,
    },
  } as unknown as Tearleads);
  const runtimeSpy = spyOn(Runtime, "useTearleadsRuntime").mockReturnValue({
    infra: { dbStatus: "ready" },
    util: { logError: () => undefined },
  } as unknown as Runtime.RuntimeSnapshot);
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => runtimeSpy.mockRestore(),
  );

  const captured: {
    host: EngineHostContextValue | null;
    queryState: CalendarQueryState | null;
  } = {
    host: null,
    queryState: null,
  };
  const domainScope = createDomainScope();
  const EMPTY_STRINGS: ReadonlyArray<string> = [];

  function Probe({
    categories,
  }: {
    readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  }) {
    captured.host = useOptionalEngineHost();
    captured.queryState = useCalendarDataQuery({
      categories,
      containersReady: true,
      currentOrganizationId: "org-1",
      domainScope,
      rangeEnd: "2026-06-30",
      rangeStart: "2026-06-01",
      refreshRevision: 0,
      trashContainerIds: EMPTY_STRINGS,
      visibleForeignSystemContainerNames: EMPTY_STRINGS,
      visibleSystemSlotList: EMPTY_STRINGS,
    });
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const eventOnlyCategories: ReadonlyArray<DocumentCalendarCategory> = [
    "event",
  ];
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe categories={eventOnlyCategories} />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  // Legacy mode: reads from legacy SQLite containerContents.queryCalendarItems.
  await waitFor(() => {
    expect(captured.queryState?.status).toBe("ready");
    expect(captured.queryState?.items.map((item) => item.title)).toEqual([
      "Legacy Event",
    ]);
  });

  const legacyCallsBeforeOpen = queryCalendarItems.mock.calls.length;
  await act(async () => {
    await captured.host?.open({
      dbName: "calendar-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

  // Live Rust calendar slice renders and respects active category filter ("event" only).
  await waitFor(() => {
    expect(captured.queryState?.status).toBe("ready");
    expect(captured.queryState?.items.map((item) => item.title)).toEqual([
      "Architecture Review",
    ]);
  });
  expect(queryCalendarItems.mock.calls.length).toBe(legacyCallsBeforeOpen);
  expect(requestedRanges.at(-1)).toEqual({
    endDate: "2026-06-30",
    startDate: "2026-06-01",
  });

  // Push invalidation refreshes live calendar items reactively.
  revision = 2;
  items = [
    ...items,
    {
      allDay: false,
      category: "event",
      endDate: "2026-06-16",
      endTime: "15:00",
      itemKey: "ev-2",
      localId: "cal-1",
      location: "Room B",
      startDate: "2026-06-16",
      startTime: "14:00",
      title: "Launch Sync",
    },
  ];
  act(() => {
    pushHandlers?.onInvalidateSlices?.(["calendar"]);
  });

  await waitFor(() => {
    expect(captured.queryState?.requestId).toBe(2);
    expect(captured.queryState?.items.map((item) => item.title)).toEqual([
      "Architecture Review",
      "Launch Sync",
    ]);
  });

  // Closing the Rust engine seamlessly restores legacy SQLite calendar queries.
  await act(async () => {
    await captured.host?.close();
  });

  await waitFor(() => {
    expect(captured.queryState?.items.map((item) => item.title)).toEqual([
      "Legacy Event",
    ]);
  });

  view.unmount();
});
