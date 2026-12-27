import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { CalendarEventDraft } from "@tearleads/app-domain/document-types/calendar/calendarEventFields";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import * as CalendarDocModule from "../../../document-types/calendar/useCalendarDocument";
import { LogProvider } from "../../../providers/logging/LogProvider";
import * as DocumentsProviderModule from "../../../stores/documents/DocumentsProvider";
import { useCalendarModalState } from "../hooks/useCalendarController";
import { projectCalendarEngineSliceToQueryState } from "../hooks/useCalendarEngineSlice";
import type {
  CalendarModalEvent,
  CalendarModalState,
} from "../model/calendarModalMachine";
import { CalendarEventModalHost } from "./CalendarEventModal";
import * as CalendarItemDetailModalModule from "./CalendarItemDetailModal";
import { CalendarManageModalHost } from "./CalendarManageModal";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) {
    restore();
  }
});

function makeSource(
  localId: string,
  title: string,
  canWrite = true,
): CalendarSourceRow {
  return {
    canWrite,
    color: "blue",
    containerId: "root-1",
    containerName: "/",
    description: null,
    documentId: `doc-${localId}`,
    linkedContainerCount: 1,
    localId,
    organizationId: "org-1",
    timeZone: null,
    title,
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

const SAMPLE_ITEM: CalendarItemRow = {
  allDay: true,
  calendarColor: "blue",
  canWrite: true,
  category: "event",
  containerId: "root-1",
  documentId: "doc-cal-1",
  documentKind: "calendar",
  documentTitle: "Personal",
  endDate: "2026-06-10",
  endTime: null,
  exdates: [],
  itemKey: "event:r1",
  localId: "cal-1",
  location: "",
  notes: "",
  repeat: "",
  repeatInterval: 1,
  repeatUntil: null,
  rowId: "r1",
  startDate: "2026-06-10",
  startTime: null,
  timeZone: null,
  title: "Standup",
  updatedAt: "2026-06-01T00:00:00.000Z",
};

describe("CalendarEventModal hardening", () => {
  test("CalendarCreateEventModal does not silently fall back when the selected calendar disappears mid-draft", async () => {
    const addedByCalendar = new Map<string, CalendarEventDraft[]>();
    const addEventByCalendar = new Map<
      string,
      (draft: CalendarEventDraft) => Promise<boolean>
    >();
    const removeEvent = async () => true;
    const updateEvent = async () => true;
    let currentProviderLocalId = "";

    const providerSpy = spyOn(
      DocumentsProviderModule,
      "DocumentsProvider",
    ).mockImplementation((props) => {
      currentProviderLocalId = props.localId ?? "";
      return <>{props.children}</>;
    });
    const docSpy = spyOn(
      CalendarDocModule,
      "useCalendarDocument",
    ).mockImplementation(() => {
      const targetId = currentProviderLocalId;
      let addEvent = addEventByCalendar.get(targetId);
      if (!addEvent) {
        addEvent = async (draft: CalendarEventDraft) => {
          const list = addedByCalendar.get(targetId) ?? [];
          list.push(draft);
          addedByCalendar.set(targetId, list);
          return true;
        };
        addEventByCalendar.set(targetId, addEvent);
      }
      return {
        addEvent,
        canWrite: true,
        events: [],
        ready: true,
        removeEvent,
        updateEvent,
      } as unknown as ReturnType<typeof CalendarDocModule.useCalendarDocument>;
    });
    restorers.push(
      () => providerSpy.mockRestore(),
      () => docSpy.mockRestore(),
    );

    const calA = makeSource("cal-a", "Personal");
    const calB = makeSource("cal-b", "Shared Work");
    const dispatched: CalendarModalEvent[] = [];
    const revealed: string[] = [];
    let opId = 0;
    const modal: CalendarModalState = {
      dateIso: "2026-06-10",
      phase: { status: "form" },
      startTime: null,
      status: "creating-event",
    };

    const renderHost = (
      writableCalendars: ReadonlyArray<CalendarSourceRow>,
    ) => (
      <CalendarEventModalHost
        dispatchModal={(event) => dispatched.push(event)}
        hiddenCalendarSet={new Set()}
        modal={modal}
        nextModalOpId={() => {
          opId += 1;
          return opId;
        }}
        onOpenInExplorer={() => undefined}
        onRevealCalendar={(id) => revealed.push(id)}
        writableCalendars={writableCalendars}
      />
    );

    const view = render(renderHost([calA, calB]));
    const select = view.getByLabelText("Calendar") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "cal-b" } });
    expect(select.value).toBe("cal-b");

    const titleInput = view.getByLabelText("Event Title") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "Quarterly Review" } });

    // Selected calendar disappears / loses write access while calA stays writable.
    view.rerender(renderHost([calA]));

    // Must preserve the user's draft, show warning, disable submit, and NOT fall back to calA.
    expect((view.getByLabelText("Event Title") as HTMLInputElement).value).toBe(
      "Quarterly Review",
    );
    expect(view.getByRole("alert").textContent).toContain("no longer writable");
    const submitBtn = view.getByRole("button", {
      name: "Add Event",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Expected form");
    fireEvent.submit(form);
    expect(addedByCalendar.size).toBe(0);
    expect(dispatched).toEqual([]);

    // Explicitly selecting calA re-enables submission and saves to calA.
    fireEvent.change(view.getByLabelText("Calendar"), {
      target: { value: "cal-a" },
    });
    await waitFor(() =>
      expect(
        (view.getByRole("button", { name: "Add Event" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByRole("button", { name: "Add Event" }));
    await waitFor(() =>
      expect(addedByCalendar.get("cal-a")?.map((d) => d.title)).toEqual([
        "Quarterly Review",
      ]),
    );
    expect(revealed).toEqual(["cal-a"]);
  });

  test("CalendarEventModalHost passes a memoized onClose callback to CalendarItemDetailModal", () => {
    const capturedOnClose: Array<() => void> = [];
    const detailSpy = spyOn(
      CalendarItemDetailModalModule,
      "CalendarItemDetailModal",
    ).mockImplementation((props) => {
      capturedOnClose.push(props.onClose);
      return <div />;
    });
    restorers.push(() => detailSpy.mockRestore());

    const dispatchModal = () => undefined;
    const modal: CalendarModalState = {
      item: SAMPLE_ITEM,
      occurrenceDate: "2026-06-10",
      source: makeSource("cal-1", "Personal", false),
      status: "viewing-item",
    };

    const view = render(
      <CalendarEventModalHost
        dispatchModal={dispatchModal}
        hiddenCalendarSet={new Set()}
        modal={modal}
        nextModalOpId={() => 1}
        onOpenInExplorer={() => undefined}
        onRevealCalendar={() => undefined}
        writableCalendars={[]}
      />,
    );
    view.rerender(
      <CalendarEventModalHost
        dispatchModal={dispatchModal}
        hiddenCalendarSet={new Set(["cal-1"])}
        modal={modal}
        nextModalOpId={() => 1}
        onOpenInExplorer={() => undefined}
        onRevealCalendar={() => undefined}
        writableCalendars={[]}
      />,
    );

    expect(capturedOnClose).toHaveLength(2);
    expect(capturedOnClose[0]).toBe(capturedOnClose[1]);
  });

  test("useCalendarModalState keeps an open edit modal alive across loading resets with empty sources", () => {
    const source = makeSource("cal-1", "Personal", true);
    const observed: {
      dispatch: ((event: CalendarModalEvent) => void) | null;
      state: CalendarModalState;
    } = {
      dispatch: null,
      state: { status: "closed" },
    };

    function Probe(props: {
      readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
      readonly sourcesReady: boolean;
    }) {
      const { dispatchModal, modal } = useCalendarModalState(
        props.sourcesByLocalId,
        props.sourcesReady,
      );
      useEffect(() => {
        observed.state = modal;
        observed.dispatch = dispatchModal;
      });
      return null;
    }

    const readySources = new Map([[source.localId, source]]);
    const view = render(
      <Probe sourcesByLocalId={readySources} sourcesReady={true} />,
    );

    act(() => {
      observed.dispatch?.({
        item: SAMPLE_ITEM,
        occurrenceDate: "2026-06-10",
        source,
        type: "open-item",
      });
    });
    expect(observed.state.status).toBe("editing-event");

    // Transient loading reset clears sources; open edit modal must NOT close.
    view.rerender(<Probe sourcesByLocalId={new Map()} sourcesReady={false} />);
    expect(observed.state.status).toBe("editing-event");

    // Once reload finishes with the source still writable, editing continues.
    view.rerender(
      <Probe sourcesByLocalId={readySources} sourcesReady={true} />,
    );
    expect(observed.state.status).toBe("editing-event");

    // Engine-slice fallback returns status="ready" with sources=[] and
    // sourcesAuthoritative=false; open edit modal must NOT close on that.
    const sliceFallback = projectCalendarEngineSliceToQueryState(
      {
        error: null,
        revision: 2,
        slice: "calendar",
        state: { endDate: "2026-06-30", items: [], startDate: "2026-06-01" },
        status: "ready",
      },
      ["event"],
    );
    expect(sliceFallback.status).toBe("ready");
    expect(sliceFallback.sources).toEqual([]);
    expect(sliceFallback.sourcesAuthoritative).toBe(false);
    view.rerender(
      <Probe
        sourcesByLocalId={new Map()}
        sourcesReady={sliceFallback.sourcesAuthoritative}
      />,
    );
    expect(observed.state.status).toBe("editing-event");

    // Once a ready query confirms the source is gone, the modal closes.
    view.rerender(<Probe sourcesByLocalId={new Map()} sourcesReady={true} />);
    expect(observed.state.status).toBe("closed");
  });

  test("CalendarCreateModal keeps stable per-folder localIds across switches and does not silently fall back on folder loss", async () => {
    const mountedIds: Array<{ containerId: string; localId: string }> = [];
    const savedByFolder = new Map<string, Array<Record<string, string>>>();
    const setFieldsByFolder = new Map<
      string,
      (kind: string, patch: Record<string, string>) => Promise<void>
    >();
    let currentContainerId = "";
    const providerSpy = spyOn(
      DocumentsProviderModule,
      "DocumentsProvider",
    ).mockImplementation((props) => {
      currentContainerId = props.containerId ?? "";
      mountedIds.push({
        containerId: currentContainerId,
        localId: props.localId ?? "",
      });
      return <>{props.children}</>;
    });
    const useDocSpy = spyOn(
      DocumentsProviderModule,
      "useDocument",
    ).mockImplementation(() => {
      const folderId = currentContainerId;
      let setStructuredFields = setFieldsByFolder.get(folderId);
      if (!setStructuredFields) {
        setStructuredFields = async (
          _kind: string,
          patch: Record<string, string>,
        ) => {
          const list = savedByFolder.get(folderId) ?? [];
          list.push(patch);
          savedByFolder.set(folderId, list);
        };
        setFieldsByFolder.set(folderId, setStructuredFields);
      }
      return {
        canWrite: true,
        ready: true,
        setStructuredFields,
        structuredFields: {},
      } as unknown as ReturnType<typeof DocumentsProviderModule.useDocument>;
    });
    restorers.push(
      () => providerSpy.mockRestore(),
      () => useDocSpy.mockRestore(),
    );

    const folderA = { icon: null, id: "folder-a", label: "Folder A" };
    const folderB = { icon: null, id: "folder-b", label: "Folder B" };
    const folders = [folderA, folderB];
    const modal: CalendarModalState = {
      phase: { status: "form" },
      status: "creating-calendar",
    };

    const view = render(
      <LogProvider>
        <CalendarManageModalHost
          defaultFolderId={null}
          dispatchModal={() => undefined}
          folderOptions={[]}
          modal={modal}
          nextModalOpId={() => 1}
          onOpenInExplorer={() => undefined}
        />
      </LogProvider>,
    );
    expect(mountedIds).toEqual([]);

    // Folders arrive asynchronously: effect allocates a UUID for folder-a.
    view.rerender(
      <LogProvider>
        <CalendarManageModalHost
          defaultFolderId="folder-a"
          dispatchModal={() => undefined}
          folderOptions={folders}
          modal={modal}
          nextModalOpId={() => 1}
          onOpenInExplorer={() => undefined}
        />
      </LogProvider>,
    );
    await waitFor(() =>
      expect(mountedIds.some((m) => m.containerId === "folder-a")).toBe(true),
    );
    const folderAId = mountedIds.find(
      (m) => m.containerId === "folder-a",
    )?.localId;
    expect(folderAId).toBeTruthy();

    // Switching to folder-b and back to folder-a reuses each folder's stable localId.
    const select = view.getByLabelText("Folder");
    fireEvent.change(select, { target: { value: "folder-b" } });
    const folderBId = mountedIds.find(
      (m) => m.containerId === "folder-b",
    )?.localId;
    expect(folderBId).toBeTruthy();
    expect(folderBId).not.toBe(folderAId);

    fireEvent.change(select, { target: { value: "folder-a" } });
    const latestA = [...mountedIds]
      .reverse()
      .find((m) => m.containerId === "folder-a")?.localId;
    expect(latestA).toBe(folderAId);

    // Pick folder-b, type a draft, then remove folder-b mid-draft: must NOT silently fall back to folder-a.
    fireEvent.change(select, { target: { value: "folder-b" } });
    fireEvent.change(view.getByLabelText("Calendar Name"), {
      target: { value: "Team Schedule" },
    });
    view.rerender(
      <LogProvider>
        <CalendarManageModalHost
          defaultFolderId="folder-a"
          dispatchModal={() => undefined}
          folderOptions={[folderA]}
          modal={modal}
          nextModalOpId={() => 1}
          onOpenInExplorer={() => undefined}
        />
      </LogProvider>,
    );
    expect(
      (view.getByLabelText("Calendar Name") as HTMLInputElement).value,
    ).toBe("Team Schedule");
    expect(view.getByRole("alert").textContent).toContain("no longer writable");
    expect(
      (
        view.getByRole("button", {
          name: "Create Calendar",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Explicitly choosing folder-a re-enables submission and saves to folder-a.
    fireEvent.change(view.getByLabelText("Folder"), {
      target: { value: "folder-a" },
    });
    await waitFor(() =>
      expect(
        (
          view.getByRole("button", {
            name: "Create Calendar",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(view.getByRole("button", { name: "Create Calendar" }));
    await waitFor(() =>
      expect(savedByFolder.get("folder-a")).toEqual([
        {
          calendarName: "Team Schedule",
          color: "blue",
          description: "",
          timeZone: "",
        },
      ]),
    );
  });
});
