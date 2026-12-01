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
import { CalendarOverlays } from "./CalendarOverlays";
import {
  type CalendarDateContextMenuHandler,
  useCalendarContextMenu,
} from "./context-menu/CalendarContextMenu";
import { useCalendarChromeActions } from "./hooks/useCalendarChromeActions";
import {
  type CalendarController,
  useCalendarController,
} from "./hooks/useCalendarController";
import { isCalendarModalOpenEvent } from "./model/calendarModalMachine";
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
  readonly contextMenuOpen: boolean;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly goToday: CalendarController["goToday"];
  readonly hasWritableCalendar: boolean;
  readonly modalStatus: CalendarController["modal"]["status"];
  readonly setView: CalendarController["setView"];
}) {
  const {
    anchorDate,
    contextMenuOpen,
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
        contextMenuOpen ||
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
      contextMenuOpen,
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
  readonly onCreateEventAt: (
    dateIso: string,
    startTime?: string | null,
  ) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
}) {
  const {
    controller,
    hasWritableCalendar,
    onCreateEventAt,
    onDateContextMenu,
    onOpenEntry,
  } = params;
  const { anchorDate, entriesByDay, preferences, todayIso, visibleRange } =
    controller;
  const weekDays = useMemo(
    () => listDatesInRange(visibleRange.rangeStart, visibleRange.rangeEnd),
    [visibleRange.rangeEnd, visibleRange.rangeStart],
  );
  const openDay = useCallback(
    (dateIso: string) => {
      controller.selectDate(dateIso);
      controller.setView("day");
    },
    [controller],
  );

  switch (preferences.view) {
    case "month":
      return (
        <CalendarMonthView
          anchorDate={anchorDate}
          canCreateEvent={hasWritableCalendar}
          entriesByDay={entriesByDay}
          onCreateAtDate={onCreateEventAt}
          onDateContextMenu={onDateContextMenu}
          onOpenDay={openDay}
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
          onCreateAtSlot={onCreateEventAt}
          onDateContextMenu={onDateContextMenu}
          onOpenDay={openDay}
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
          onCreateAtSlot={onCreateEventAt}
          onDateContextMenu={onDateContextMenu}
          onOpenEntry={onOpenEntry}
          todayIso={todayIso}
        />
      );
    case "agenda":
      return (
        <CalendarAgendaView
          entriesByDay={entriesByDay}
          infinite={controller.agendaInfinite}
          onDateContextMenu={onDateContextMenu}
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
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly onCreateCalendar: () => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
}) {
  const {
    canCreateCalendar,
    controller,
    dispatchModal,
    onCreateCalendar,
    onDateContextMenu,
  } = params;
  const {
    anchorDate,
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
        onDateContextMenu={onDateContextMenu}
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
      onDateContextMenu,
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

function useCalendarModalActions(params: {
  readonly anchorDate: string;
  readonly closeContextMenu: () => void;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly hasWritableCalendar: boolean;
  readonly sourcesByLocalId: CalendarController["sourcesByLocalId"];
}) {
  const {
    anchorDate,
    closeContextMenu,
    dispatchModal,
    hasWritableCalendar,
    sourcesByLocalId,
  } = params;
  const dispatchCalendarModal = useCallback<
    CalendarController["dispatchModal"]
  >(
    (event) => {
      if (isCalendarModalOpenEvent(event)) {
        closeContextMenu();
      }
      dispatchModal(event);
    },
    [closeContextMenu, dispatchModal],
  );
  const openCreateEventAt = useCallback(
    (dateIso: string, startTime: string | null = null) => {
      if (!hasWritableCalendar) return;
      dispatchCalendarModal({ dateIso, startTime, type: "open-create-event" });
    },
    [dispatchCalendarModal, hasWritableCalendar],
  );
  const openCreateEvent = useCallback(() => {
    openCreateEventAt(anchorDate);
  }, [anchorDate, openCreateEventAt]);
  const openCreateCalendar = useCallback(() => {
    dispatchCalendarModal({ type: "open-create-calendar" });
  }, [dispatchCalendarModal]);
  const openEntry = useCallback(
    (entry: CalendarRenderedOccurrence) => {
      const { item, occurrenceDate } = entry.occurrence;
      const source = sourcesByLocalId.get(item.localId) ?? null;
      dispatchCalendarModal({
        item,
        occurrenceDate,
        source,
        type: "open-item",
      });
    },
    [dispatchCalendarModal, sourcesByLocalId],
  );

  return {
    dispatchCalendarModal,
    openCreateCalendar,
    openCreateEvent,
    openCreateEventAt,
    openEntry,
  };
}

function CalendarContent() {
  const controller = useCalendarController();
  const { anchorDate, dispatchModal, goToday, modal, setView } = controller;
  const hasWritableCalendar = controller.writableCalendars.length > 0;
  const canCreateCalendar = controller.writableFolderOptions.length > 0;
  const { closeContextMenu, contextMenu, handleDateContextMenu } =
    useCalendarContextMenu();
  const {
    dispatchCalendarModal,
    openCreateCalendar,
    openCreateEvent,
    openCreateEventAt,
    openEntry,
  } = useCalendarModalActions({
    anchorDate,
    closeContextMenu,
    dispatchModal,
    hasWritableCalendar,
    sourcesByLocalId: controller.sourcesByLocalId,
  });

  useCalendarChromeActions({
    canCreateCalendar,
    hasWritableCalendar,
    modalOpen: modal.status !== "closed",
    onCreateCalendar: openCreateCalendar,
    onCreateEvent: openCreateEvent,
  });
  const handleKeyDown = useCalendarKeyDownHandler({
    anchorDate,
    contextMenuOpen: contextMenu !== null,
    dispatchModal: dispatchCalendarModal,
    goToday,
    hasWritableCalendar,
    modalStatus: modal.status,
    setView,
  });
  useCalendarSidebarSync({
    canCreateCalendar,
    controller,
    dispatchModal: dispatchCalendarModal,
    onCreateCalendar: openCreateCalendar,
    onDateContextMenu: handleDateContextMenu,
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
          onCreateEventAt={openCreateEventAt}
          onDateContextMenu={handleDateContextMenu}
          onOpenEntry={openEntry}
        />
      </MiniAppPanel>
      <CalendarOverlays
        canCreateCalendar={canCreateCalendar}
        closeContextMenu={closeContextMenu}
        contextMenu={contextMenu}
        controller={controller}
        dispatchModal={dispatchCalendarModal}
        hasWritableCalendar={hasWritableCalendar}
        onCreateCalendar={openCreateCalendar}
        onCreateEventAt={openCreateEventAt}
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
