import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "@tearleads/windowing";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useMemo,
} from "react";
import {
  MiniAppPanel,
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import { useCalendarChromeActions } from "./hooks/useCalendarChromeActions";
import {
  type CalendarController,
  useCalendarController,
} from "./hooks/useCalendarController";
import { CalendarEventModalHost } from "./modal/CalendarEventModal";
import { CalendarManageModalHost } from "./modal/CalendarManageModal";
import {
  type CalendarRenderedOccurrence,
  listDatesInRange,
} from "./model/calendarViewModel";
import { CalendarSidebar } from "./sidebar/CalendarSidebar";
import { CalendarToolbar } from "./toolbar/CalendarToolbar";
import { CalendarAgendaView } from "./views/CalendarAgendaView";
import { CalendarMonthView } from "./views/CalendarMonthView";
import { CalendarTimeGrid } from "./views/CalendarTimeGrid";
import "./Calendar.css";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function useCalendarKeyDownHandler(params: {
  readonly anchorDate: string;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly goToday: CalendarController["goToday"];
  readonly hasWritableCalendar: boolean;
  readonly modalStatus: CalendarController["modal"]["status"];
  readonly setView: CalendarController["setView"];
}) {
  const {
    anchorDate,
    dispatchModal,
    goToday,
    hasWritableCalendar,
    modalStatus,
    setView,
  } = params;
  return useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (
        modalStatus !== "closed" ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableKeyboardTarget(event.target)
      ) {
        return;
      }
      switch (event.key.toLowerCase()) {
        case "t":
          goToday();
          break;
        case "1":
          setView("month");
          break;
        case "2":
          setView("week");
          break;
        case "3":
          setView("day");
          break;
        case "4":
          setView("agenda");
          break;
        case "n":
          if (hasWritableCalendar) {
            dispatchModal({ dateIso: anchorDate, type: "open-create-event" });
          }
          break;
      }
    },
    [
      anchorDate,
      dispatchModal,
      goToday,
      hasWritableCalendar,
      modalStatus,
      setView,
    ],
  );
}

function CalendarStatusBanner({
  controller,
}: {
  readonly controller: CalendarController;
}) {
  const { backfillState, queryState } = controller;
  if (queryState.status === "error") {
    return (
      <MiniAppStatus as="span" tone="error">
        {queryState.message}
      </MiniAppStatus>
    );
  }
  if (backfillState.status === "error") {
    return (
      <MiniAppStatus as="span" tone="error">
        {backfillState.message}
      </MiniAppStatus>
    );
  }
  if (backfillState.status === "indexing") {
    return (
      <MiniAppStatus as="span">
        Indexing calendar dates ({backfillState.indexedCount} of{" "}
        {backfillState.totalCount})…
      </MiniAppStatus>
    );
  }
  if (queryState.unhydratedDocumentCount > 0) {
    const count = queryState.unhydratedDocumentCount;
    return (
      <MiniAppStatus as="span">
        {count} {count === 1 ? "document is" : "documents are"} still
        downloading; some dates may appear once synced.
      </MiniAppStatus>
    );
  }
  return null;
}

function CalendarActiveView(params: {
  readonly controller: CalendarController;
  readonly hasWritableCalendar: boolean;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const { controller, hasWritableCalendar, onOpenEntry } = params;
  const { anchorDate, entriesByDay, preferences, todayIso, visibleRange } =
    controller;
  const weekDays = useMemo(
    () => listDatesInRange(visibleRange.rangeStart, visibleRange.rangeEnd),
    [visibleRange.rangeEnd, visibleRange.rangeStart],
  );

  switch (preferences.view) {
    case "month":
      return (
        <CalendarMonthView
          anchorDate={anchorDate}
          canCreateEvent={hasWritableCalendar}
          entriesByDay={entriesByDay}
          onCreateAtDate={(dateIso) =>
            controller.dispatchModal({ dateIso, type: "open-create-event" })
          }
          onOpenDay={(dateIso) => {
            controller.selectDate(dateIso);
            controller.setView("day");
          }}
          onOpenEntry={onOpenEntry}
          todayIso={todayIso}
          weekStartsOn={preferences.weekStartsOn}
        />
      );
    case "week":
      return (
        <CalendarTimeGrid
          canCreateEvent={hasWritableCalendar}
          days={weekDays}
          entriesByDay={entriesByDay}
          label="Week grid"
          onCreateAtSlot={(dateIso, startTime) =>
            controller.dispatchModal({
              dateIso,
              startTime,
              type: "open-create-event",
            })
          }
          onOpenDay={(dateIso) => {
            controller.selectDate(dateIso);
            controller.setView("day");
          }}
          onOpenEntry={onOpenEntry}
          todayIso={todayIso}
        />
      );
    case "day":
      return (
        <CalendarTimeGrid
          canCreateEvent={hasWritableCalendar}
          days={[anchorDate]}
          entriesByDay={entriesByDay}
          label="Day grid"
          onCreateAtSlot={(dateIso, startTime) =>
            controller.dispatchModal({
              dateIso,
              startTime,
              type: "open-create-event",
            })
          }
          onOpenEntry={onOpenEntry}
          todayIso={todayIso}
        />
      );
    case "agenda":
      return (
        <CalendarAgendaView
          entriesByDay={entriesByDay}
          onOpenEntry={onOpenEntry}
          rangeEnd={visibleRange.rangeEnd}
          rangeStart={visibleRange.rangeStart}
          sourcesByLocalId={controller.sourcesByLocalId}
          todayIso={todayIso}
        />
      );
  }
}

function useCalendarSidebarSync(params: {
  readonly canCreateCalendar: boolean;
  readonly controller: CalendarController;
  readonly onCreateCalendar: () => void;
}) {
  const { canCreateCalendar, controller, onCreateCalendar } = params;
  const {
    anchorDate,
    dispatchModal,
    hiddenCalendarSet,
    myCalendars,
    preferences,
    selectDate,
    setWeekStartsOn,
    sharedCalendars,
    todayIso,
    toggleCalendarVisibility,
    toggleOverlay,
  } = controller;
  const { overlays, weekStartsOn } = preferences;
  const { setSidebar } = useWindowSidebar();
  const handleEditCalendar = useCallback(
    (source: (typeof myCalendars)[number]) =>
      dispatchModal({ source, type: "open-edit-calendar" }),
    [dispatchModal],
  );
  const sidebarNode = useMemo(
    () => (
      <CalendarSidebar
        anchorDate={anchorDate}
        canCreateCalendar={canCreateCalendar}
        hiddenCalendarSet={hiddenCalendarSet}
        myCalendars={myCalendars}
        onCreateCalendar={onCreateCalendar}
        onEditCalendar={handleEditCalendar}
        onSelectDate={selectDate}
        onSetWeekStartsOn={setWeekStartsOn}
        onToggleCalendar={toggleCalendarVisibility}
        onToggleOverlay={toggleOverlay}
        overlays={overlays}
        sharedCalendars={sharedCalendars}
        todayIso={todayIso}
        weekStartsOn={weekStartsOn}
      />
    ),
    [
      anchorDate,
      canCreateCalendar,
      handleEditCalendar,
      hiddenCalendarSet,
      myCalendars,
      onCreateCalendar,
      overlays,
      selectDate,
      setWeekStartsOn,
      sharedCalendars,
      todayIso,
      toggleCalendarVisibility,
      toggleOverlay,
      weekStartsOn,
    ],
  );

  useRegisteredWindowSidebar({
    enabled: true,
    setSidebar,
    sidebar: sidebarNode,
  });
}

function CalendarContent() {
  const controller = useCalendarController();
  const {
    anchorDate,
    dispatchModal,
    goToday,
    modal,
    nextModalOpId,
    revealCalendar,
    setView,
    sourcesByLocalId,
  } = controller;
  const hasWritableCalendar = controller.writableCalendars.length > 0;
  const canCreateCalendar = controller.writableFolderOptions.length > 0;

  const openCreateEvent = useCallback(() => {
    dispatchModal({ dateIso: anchorDate, type: "open-create-event" });
  }, [anchorDate, dispatchModal]);

  const openCreateCalendar = useCallback(() => {
    dispatchModal({ type: "open-create-calendar" });
  }, [dispatchModal]);

  const openEntry = useCallback(
    (entry: CalendarRenderedOccurrence) => {
      const { item, occurrenceDate } = entry.occurrence;
      const source = sourcesByLocalId.get(item.localId) ?? null;
      dispatchModal({ item, occurrenceDate, source, type: "open-item" });
    },
    [dispatchModal, sourcesByLocalId],
  );

  useCalendarChromeActions({
    canCreateCalendar,
    hasWritableCalendar,
    modalOpen: modal.status !== "closed",
    onCreateCalendar: openCreateCalendar,
    onCreateEvent: openCreateEvent,
  });
  const handleKeyDown = useCalendarKeyDownHandler({
    anchorDate,
    dispatchModal,
    goToday,
    hasWritableCalendar,
    modalStatus: modal.status,
    setView,
  });
  useCalendarSidebarSync({
    canCreateCalendar,
    controller,
    onCreateCalendar: openCreateCalendar,
  });

  return (
    <MiniAppRoot className="calendar-app" onKeyDown={handleKeyDown}>
      <MiniAppPanel className="calendar-main">
        <CalendarToolbar
          anchorDate={controller.anchorDate}
          canCreateCalendar={canCreateCalendar}
          hasWritableCalendar={hasWritableCalendar}
          onCreateCalendar={openCreateCalendar}
          onCreateEvent={openCreateEvent}
          onNext={controller.goNext}
          onPrev={controller.goPrev}
          onSelectView={controller.setView}
          onToday={controller.goToday}
          view={controller.preferences.view}
          weekStartsOn={controller.preferences.weekStartsOn}
        />
        <CalendarStatusBanner controller={controller} />
        <CalendarActiveView
          controller={controller}
          hasWritableCalendar={hasWritableCalendar}
          onOpenEntry={openEntry}
        />
      </MiniAppPanel>
      <CalendarEventModalHost
        dispatchModal={dispatchModal}
        hiddenCalendarSet={controller.hiddenCalendarSet}
        modal={controller.modal}
        nextModalOpId={nextModalOpId}
        onOpenInExplorer={controller.openDocumentInExplorer}
        onRevealCalendar={revealCalendar}
        writableCalendars={controller.writableCalendars}
      />
      <CalendarManageModalHost
        defaultFolderId={controller.defaultFolderId}
        dispatchModal={dispatchModal}
        folderOptions={controller.writableFolderOptions}
        modal={controller.modal}
        nextModalOpId={nextModalOpId}
        onOpenInExplorer={controller.openDocumentInExplorer}
      />
    </MiniAppRoot>
  );
}

function CalendarScopeBoundary() {
  const {
    state: { domainScope },
  } = useTearleadsRuntime();
  return <CalendarContent key={domainScope.id} />;
}

export function Calendar() {
  return (
    <SystemBootstrapGate message="Setting up your calendar">
      <CalendarScopeBoundary />
    </SystemBootstrapGate>
  );
}
