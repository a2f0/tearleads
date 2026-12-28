import type { CalendarItemRow } from "@tearleads/client-sdk";
import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "@tearleads/windowing";
import { useCallback, useMemo } from "react";
import {
  MiniAppPanel,
  MiniAppRoot,
} from "../../components/mini-app/MiniAppLayout";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import {
  type OpenSearchFocusRequest,
  useOpenSearchFocus,
  useOpenSearchFocusRequest,
} from "../shared/search/useOpenSearchFocus";
import { CalendarOverlays } from "./CalendarOverlays";
import { CalendarStatusBanner } from "./CalendarStatusBanner";
import {
  type CalendarDateContextMenuHandler,
  useCalendarContextMenu,
} from "./context-menu/CalendarContextMenu";
import { useCalendarChromeActions } from "./hooks/useCalendarChromeActions";
import {
  type CalendarController,
  useCalendarController,
} from "./hooks/useCalendarController";
import { useCalendarKeyDownHandler } from "./hooks/useCalendarKeyDownHandler";
import { CalendarItemPanel } from "./item/CalendarItemPanel";
import {
  canEditCalendarItem,
  isCalendarModalOpenEvent,
} from "./model/calendarModalMachine";
import type { CalendarRenderedOccurrence } from "./model/calendarViewModel";
import { CalendarSearchResultsView } from "./search/CalendarSearchResultsView";
import type { ResolvedCalendarSearchMatch } from "./search/calendarSearchViewModel";
import { CalendarSidebar } from "./sidebar/CalendarSidebar";
import { CalendarToolbar } from "./toolbar/CalendarToolbar";
import { CalendarActiveView } from "./views/CalendarActiveView";
import { CalendarVisitedOccurrenceProvider } from "./views/CalendarEntryButton";
import "./Calendar.css";

/** A date chosen beside an open item shows the calendar at that date. */
function useSidebarDateSelection(controller: CalendarController) {
  const { leaveItem, openItem, selectDate } = controller;
  const itemOpen = openItem.status !== "closed";
  return useCallback(
    (dateIso: string) => {
      selectDate(dateIso);
      if (itemOpen) leaveItem();
    },
    [itemOpen, leaveItem, selectDate],
  );
}

function useCalendarSidebarSync(params: {
  readonly canCreateCalendar: boolean;
  readonly canImportIcs: boolean;
  readonly controller: CalendarController;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly onCreateCalendar: () => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onImportIcs: () => void;
}) {
  const {
    canCreateCalendar,
    canImportIcs,
    controller,
    dispatchModal,
    onCreateCalendar,
    onDateContextMenu,
    onImportIcs,
  } = params;
  const {
    anchorDate,
    hiddenCalendarSet,
    myCalendars,
    preferences,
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
  const handleSelectDate = useSidebarDateSelection(controller);
  const sidebarNode = useMemo(
    () => (
      <CalendarSidebar
        anchorDate={anchorDate}
        canCreateCalendar={canCreateCalendar}
        canImportIcs={canImportIcs}
        hiddenCalendarSet={hiddenCalendarSet}
        myCalendars={myCalendars}
        onCreateCalendar={onCreateCalendar}
        onDateContextMenu={onDateContextMenu}
        onEditCalendar={handleEditCalendar}
        onImportIcs={onImportIcs}
        onSelectDate={handleSelectDate}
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
      canImportIcs,
      handleEditCalendar,
      handleSelectDate,
      hiddenCalendarSet,
      myCalendars,
      onCreateCalendar,
      onDateContextMenu,
      onImportIcs,
      overlays,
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
  readonly clearSearch: () => void;
  readonly closeContextMenu: () => void;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly hasWritableCalendar: boolean;
  readonly selectDate: CalendarController["selectDate"];
  readonly sourcesByLocalId: CalendarController["sourcesByLocalId"];
  readonly viewItem: CalendarController["viewItem"];
}) {
  const {
    anchorDate,
    clearSearch,
    closeContextMenu,
    dispatchModal,
    hasWritableCalendar,
    selectDate,
    sourcesByLocalId,
    viewItem,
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
  const openImportIcs = useCallback(() => {
    dispatchCalendarModal({ type: "open-import-ics" });
  }, [dispatchCalendarModal]);
  const openItem = useCallback(
    (item: CalendarItemRow, occurrenceDate: string) => {
      const source = sourcesByLocalId.get(item.localId) ?? null;
      if (canEditCalendarItem(item, source)) {
        dispatchCalendarModal({
          item,
          occurrenceDate,
          source,
          type: "open-edit-event",
        });
      } else {
        closeContextMenu();
        viewItem(item, occurrenceDate);
      }
    },
    [closeContextMenu, dispatchCalendarModal, sourcesByLocalId, viewItem],
  );
  const openEntry = useCallback(
    ({ occurrence }: CalendarRenderedOccurrence) =>
      openItem(occurrence.item, occurrence.occurrenceDate),
    [openItem],
  );
  const openSearchMatch = useCallback(
    (match: ResolvedCalendarSearchMatch) => {
      const { occurrence, row } = match;
      clearSearch();
      selectDate(occurrence.occurrenceDate);
      openItem(row, occurrence.occurrenceDate);
    },
    [clearSearch, openItem, selectDate],
  );

  return {
    dispatchCalendarModal,
    openCreateCalendar,
    openCreateEvent,
    openCreateEventAt,
    openEntry,
    openImportIcs,
    openItem,
    openSearchMatch,
  };
}

function CalendarMainPanel(params: {
  readonly canCreateCalendar: boolean;
  readonly controller: CalendarController;
  readonly hasWritableCalendar: boolean;
  readonly onCreateCalendar: () => void;
  readonly onCreateEvent: () => void;
  readonly onCreateEventAt: (
    dateIso: string,
    startTime?: string | null,
  ) => void;
  readonly onDateContextMenu: CalendarDateContextMenuHandler;
  readonly onOpenEntry: (entry: CalendarRenderedOccurrence) => void;
  readonly onOpenSearchMatch: (match: ResolvedCalendarSearchMatch) => void;
}) {
  const {
    canCreateCalendar,
    controller,
    hasWritableCalendar,
    onCreateCalendar,
    onCreateEvent,
    onCreateEventAt,
    onDateContextMenu,
    onOpenEntry,
    onOpenSearchMatch,
  } = params;
  const { search } = controller;

  return (
    <MiniAppPanel className="calendar-main">
      <CalendarToolbar
        anchorDate={controller.anchorDate}
        canCreateCalendar={canCreateCalendar}
        hasWritableCalendar={hasWritableCalendar}
        onChangeSearchQuery={search.setQuery}
        onCreateCalendar={onCreateCalendar}
        onCreateEvent={onCreateEvent}
        onFocusSearchResults={search.focusFirstResult}
        onNext={controller.goNext}
        onPrev={controller.goPrev}
        onSelectView={controller.setView}
        onToday={controller.goToday}
        searchInputRef={search.searchInputRef}
        searchQuery={search.query}
        view={controller.preferences.view}
        weekStartsOn={controller.preferences.weekStartsOn}
      />
      <CalendarStatusBanner controller={controller} />
      {search.isSearchActive ? (
        <CalendarSearchResultsView
          dateGroups={search.dateGroups}
          displayed={search.displayed}
          effectiveQuery={search.effectiveQuery}
          onFocusSearch={search.focusSearch}
          onSelectMatch={onOpenSearchMatch}
          onSetSortMode={search.setSortMode}
          query={search.query}
          resolvedMatches={search.resolvedMatches}
          resultsContainerRef={search.resultsContainerRef}
          searchState={search.searchState}
          sortMode={search.sortMode}
          sourcesByLocalId={controller.sourcesByLocalId}
          todayIso={controller.todayIso}
        />
      ) : (
        <CalendarActiveView
          controller={controller}
          hasWritableCalendar={hasWritableCalendar}
          onCreateEventAt={onCreateEventAt}
          onDateContextMenu={onDateContextMenu}
          onOpenEntry={onOpenEntry}
        />
      )}
    </MiniAppPanel>
  );
}

/** The calendar, or in its place the item open from it. */
function CalendarPane({
  onEditItem,
  ...params
}: Parameters<typeof CalendarMainPanel>[0] &
  Pick<Parameters<typeof CalendarItemPanel>[0], "onEditItem">) {
  const { controller } = params;
  return controller.openItem.status === "closed" ? (
    <CalendarVisitedOccurrenceProvider value={controller.visitedKey}>
      <CalendarMainPanel {...params} />
    </CalendarVisitedOccurrenceProvider>
  ) : (
    <CalendarItemPanel controller={controller} onEditItem={onEditItem} />
  );
}

function CalendarContent({
  openSearchFocus,
}: {
  readonly openSearchFocus: OpenSearchFocusRequest;
}) {
  const controller = useCalendarController();
  const {
    anchorDate,
    dispatchModal,
    goToday,
    modal,
    search,
    selectDate,
    setView,
  } = controller;
  const hasWritableCalendar = controller.writableCalendars.length > 0;
  const canCreateCalendar = controller.writableFolderOptions.length > 0;
  const canImportIcs = hasWritableCalendar || canCreateCalendar;
  useOpenSearchFocus(search.searchInputRef, openSearchFocus);
  const { closeContextMenu, contextMenu, handleDateContextMenu } =
    useCalendarContextMenu();
  const modalActions = useCalendarModalActions({
    anchorDate,
    clearSearch: search.clearSearch,
    closeContextMenu,
    dispatchModal,
    hasWritableCalendar,
    selectDate,
    sourcesByLocalId: controller.sourcesByLocalId,
    viewItem: controller.viewItem,
  });

  useCalendarChromeActions({
    canCreateCalendar,
    canImportIcs,
    hasWritableCalendar,
    modalOpen: modal.status !== "closed",
    onCreateCalendar: modalActions.openCreateCalendar,
    onCreateEvent: modalActions.openCreateEvent,
    onImportIcs: modalActions.openImportIcs,
  });
  const handleKeyDown = useCalendarKeyDownHandler({
    anchorDate,
    clearSearch: search.clearSearch,
    contextMenuOpen: contextMenu !== null,
    dispatchModal: modalActions.dispatchCalendarModal,
    focusSearch: search.focusSearch,
    goToday,
    hasWritableCalendar,
    isSearchActive: search.isSearchActive,
    itemOpen: controller.openItem.status !== "closed",
    modalStatus: modal.status,
    setView,
  });
  useCalendarSidebarSync({
    canCreateCalendar,
    canImportIcs,
    controller,
    dispatchModal: modalActions.dispatchCalendarModal,
    onCreateCalendar: modalActions.openCreateCalendar,
    onDateContextMenu: handleDateContextMenu,
    onImportIcs: modalActions.openImportIcs,
  });

  return (
    <MiniAppRoot className="calendar-app" onKeyDown={handleKeyDown}>
      <CalendarPane
        canCreateCalendar={canCreateCalendar}
        controller={controller}
        hasWritableCalendar={hasWritableCalendar}
        onCreateCalendar={modalActions.openCreateCalendar}
        onCreateEvent={modalActions.openCreateEvent}
        onCreateEventAt={modalActions.openCreateEventAt}
        onDateContextMenu={handleDateContextMenu}
        onEditItem={modalActions.openItem}
        onOpenEntry={modalActions.openEntry}
        onOpenSearchMatch={modalActions.openSearchMatch}
      />
      <CalendarOverlays
        canCreateCalendar={canCreateCalendar}
        closeContextMenu={closeContextMenu}
        contextMenu={contextMenu}
        controller={controller}
        dispatchModal={modalActions.dispatchCalendarModal}
        hasWritableCalendar={hasWritableCalendar}
        onCreateCalendar={modalActions.openCreateCalendar}
        onCreateEventAt={modalActions.openCreateEventAt}
      />
    </MiniAppRoot>
  );
}

function CalendarScopeBoundary({
  openSearchFocus,
}: {
  readonly openSearchFocus: OpenSearchFocusRequest;
}) {
  const {
    state: { domainScope },
  } = useTearleadsRuntime();
  return (
    <CalendarContent key={domainScope.id} openSearchFocus={openSearchFocus} />
  );
}

export function Calendar() {
  // Asked here, above the setup gate: the search box takes focus once, as
  // Calendar opens, like Explorer's folder search.
  const openSearchFocus = useOpenSearchFocusRequest();
  return (
    <SystemBootstrapGate message="Setting up your calendar">
      <CalendarScopeBoundary openSearchFocus={openSearchFocus} />
    </SystemBootstrapGate>
  );
}
