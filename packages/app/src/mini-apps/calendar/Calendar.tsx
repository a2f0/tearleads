import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "@tearleads/windowing";
import { useCallback, useMemo } from "react";
import {
  MiniAppPanel,
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import {
  type OpenSearchFocusRequest,
  useOpenSearchFocus,
  useOpenSearchFocusRequest,
} from "../shared/search/useOpenSearchFocus";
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
import { useCalendarKeyDownHandler } from "./hooks/useCalendarKeyDownHandler";
import { isCalendarModalOpenEvent } from "./model/calendarModalMachine";
import type { CalendarRenderedOccurrence } from "./model/calendarViewModel";
import { CalendarSearchResultsView } from "./search/CalendarSearchResultsView";
import type { ResolvedCalendarSearchMatch } from "./search/calendarSearchViewModel";
import { CalendarSidebar } from "./sidebar/CalendarSidebar";
import { CalendarToolbar } from "./toolbar/CalendarToolbar";
import { CalendarActiveView } from "./views/CalendarActiveView";
import "./Calendar.css";

function CalendarStatusBanner({
  controller,
}: {
  readonly controller: CalendarController;
}) {
  const { backfillState, queryState, search } = controller;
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
  const unhydratedCount = Math.max(
    queryState.unhydratedDocumentCount,
    search.searchState.unhydratedDocumentCount,
  );
  if (unhydratedCount > 0) {
    return (
      <MiniAppStatus as="span">
        {unhydratedCount}{" "}
        {unhydratedCount === 1 ? "document is" : "documents are"} still
        downloading; some dates may appear once synced.
      </MiniAppStatus>
    );
  }
  return null;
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
        canImportIcs={canImportIcs}
        hiddenCalendarSet={hiddenCalendarSet}
        myCalendars={myCalendars}
        onCreateCalendar={onCreateCalendar}
        onDateContextMenu={onDateContextMenu}
        onEditCalendar={handleEditCalendar}
        onImportIcs={onImportIcs}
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
      canImportIcs,
      handleEditCalendar,
      hiddenCalendarSet,
      myCalendars,
      onCreateCalendar,
      onDateContextMenu,
      onImportIcs,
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
  readonly clearSearch: () => void;
  readonly closeContextMenu: () => void;
  readonly dispatchModal: CalendarController["dispatchModal"];
  readonly hasWritableCalendar: boolean;
  readonly selectDate: CalendarController["selectDate"];
  readonly sourcesByLocalId: CalendarController["sourcesByLocalId"];
}) {
  const {
    anchorDate,
    clearSearch,
    closeContextMenu,
    dispatchModal,
    hasWritableCalendar,
    selectDate,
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
  const openImportIcs = useCallback(() => {
    dispatchCalendarModal({ type: "open-import-ics" });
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
  const openSearchMatch = useCallback(
    (match: ResolvedCalendarSearchMatch) => {
      const { occurrence, row } = match;
      clearSearch();
      selectDate(occurrence.occurrenceDate);
      dispatchCalendarModal({
        item: row,
        occurrenceDate: occurrence.occurrenceDate,
        source: sourcesByLocalId.get(row.localId) ?? null,
        type: "open-item",
      });
    },
    [clearSearch, dispatchCalendarModal, selectDate, sourcesByLocalId],
  );

  return {
    dispatchCalendarModal,
    openCreateCalendar,
    openCreateEvent,
    openCreateEventAt,
    openEntry,
    openImportIcs,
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
      <CalendarMainPanel
        canCreateCalendar={canCreateCalendar}
        controller={controller}
        hasWritableCalendar={hasWritableCalendar}
        onCreateCalendar={modalActions.openCreateCalendar}
        onCreateEvent={modalActions.openCreateEvent}
        onCreateEventAt={modalActions.openCreateEventAt}
        onDateContextMenu={handleDateContextMenu}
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
