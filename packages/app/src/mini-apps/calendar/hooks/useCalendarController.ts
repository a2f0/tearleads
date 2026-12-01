import type {
  CalendarSourceRow,
  ContainerNode,
  DocumentCalendarCategory,
} from "@tearleads/client-sdk";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { localTodayIso } from "../../../document-types/calendar/calendarRecurrence";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import {
  buildSortedContainerSelectOptions,
  type ContainerSelectOption,
} from "../../shared/containers/containerTreeModel";
import { useVisibleSearchFolders } from "../../shared/search/useVisibleSearchFolders";
import {
  type CalendarAgendaState,
  createInitialCalendarAgendaState,
  resolveEffectiveRenderRange,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import {
  INITIAL_CALENDAR_MODAL_STATE,
  transitionCalendarModal,
} from "../model/calendarModalMachine";
import type {
  CalendarDisplayPreferences,
  CalendarViewMode,
} from "../model/calendarPreferences";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import {
  buildCalendarDayEntries,
  computeCalendarVisibleRange,
  partitionCalendarSources,
} from "../model/calendarViewModel";
import { useCalendarSearch } from "../search/useCalendarSearch";
import type { CalendarAgendaInfiniteBinding } from "./useCalendarAgendaScroll";
import { useCalendarIndexBackfill } from "./useCalendarIndexBackfill";
import { useCalendarPreferences } from "./useCalendarPreferences";
import { useCalendarDataQuery } from "./useCalendarQuery";

function isUnderContainerIds(
  node: ContainerNode,
  nodesById: ReadonlyMap<string, ContainerNode>,
  excludedIds: ReadonlySet<string>,
): boolean {
  const visited = new Set<string>();
  let cursor: ContainerNode | undefined = node;
  while (cursor && !visited.has(cursor.id)) {
    if (excludedIds.has(cursor.id)) return true;
    visited.add(cursor.id);
    cursor = cursor.parentId ? nodesById.get(cursor.parentId) : undefined;
  }
  return false;
}

function collectWritableFolderOptions(params: {
  readonly currentOrganizationId: string | null;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly trashContainerIds: ReadonlyArray<string>;
}): {
  readonly defaultFolderId: string | null;
  readonly options: ReadonlyArray<ContainerSelectOption>;
} {
  const trashSet = new Set(params.trashContainerIds);
  const writableNodes: ContainerNode[] = [];
  for (const node of params.nodesById.values()) {
    if (
      (node.systemSlot ?? null) !== null ||
      node.effectiveAccessLevel === "read" ||
      isUnderContainerIds(node, params.nodesById, trashSet)
    ) {
      continue;
    }
    writableNodes.push(node);
  }
  const options = buildSortedContainerSelectOptions(
    writableNodes,
    params.nodesById,
  );
  const personalRoot =
    writableNodes.find(
      (node) =>
        node.parentId === null &&
        (params.currentOrganizationId === null ||
          node.organizationId === params.currentOrganizationId),
    ) ??
    writableNodes.find((node) => node.parentId === null) ??
    writableNodes[0];

  return {
    defaultFolderId: personalRoot?.id ?? null,
    options,
  };
}

function buildActiveCategories(
  overlays: CalendarDisplayPreferences["overlays"],
): DocumentCalendarCategory[] {
  const categories: DocumentCalendarCategory[] = ["event"];
  if (overlays.expiration) categories.push("expiration");
  if (overlays.birthday) categories.push("birthday");
  if (overlays.todo_due) categories.push("todo_due");
  return categories;
}

function msUntilNextLocalMidnight(): number {
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
  );
  return Math.max(1000, nextMidnight.getTime() - now.getTime());
}

function useCalendarTodayIso(): string {
  const [todayIso, setTodayIso] = useState<string>(() => localTodayIso());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      const next = localTodayIso();
      setTodayIso((current) => (current === next ? current : next));
    };
    const scheduleMidnight = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        refresh();
        scheduleMidnight();
      }, msUntilNextLocalMidnight());
    };
    scheduleMidnight();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  return todayIso;
}

function useCalendarDerivedState(params: {
  readonly currentOrganizationId: string | null;
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly items: ReadonlyArray<
    ReturnType<typeof useCalendarDataQuery>["items"][number]
  >;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly trashContainerIds: ReadonlyArray<string>;
}) {
  const {
    currentOrganizationId,
    hiddenCalendarIds,
    items,
    nodesById,
    rangeEnd,
    rangeStart,
    sources,
    trashContainerIds,
  } = params;

  const sourcesByLocalId = useMemo(
    () => new Map(sources.map((source) => [source.localId, source])),
    [sources],
  );
  const hiddenCalendarSet = useMemo(
    () => new Set(hiddenCalendarIds),
    [hiddenCalendarIds],
  );
  const visibleItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.category !== "event" || !hiddenCalendarSet.has(item.localId),
      ),
    [hiddenCalendarSet, items],
  );
  const calendarColorByLocalId = useMemo(
    () => new Map(sources.map((source) => [source.localId, source.color])),
    [sources],
  );
  const entriesByDay = useMemo(
    () =>
      buildCalendarDayEntries({
        calendarColorByLocalId,
        items: visibleItems,
        rangeEnd,
        rangeStart,
      }),
    [calendarColorByLocalId, rangeEnd, rangeStart, visibleItems],
  );
  const { myCalendars, sharedCalendars } = useMemo(
    () => partitionCalendarSources(sources, currentOrganizationId),
    [currentOrganizationId, sources],
  );
  const writableCalendars = useMemo(
    () => sources.filter((source) => source.canWrite),
    [sources],
  );
  const writableFolders = useMemo(
    () =>
      collectWritableFolderOptions({
        currentOrganizationId,
        nodesById,
        trashContainerIds,
      }),
    [currentOrganizationId, nodesById, trashContainerIds],
  );

  return {
    calendarColorByLocalId,
    defaultFolderId: writableFolders.defaultFolderId,
    entriesByDay,
    hiddenCalendarSet,
    myCalendars,
    sharedCalendars,
    sourcesByLocalId,
    writableCalendars,
    writableFolderOptions: writableFolders.options,
  };
}

function useCalendarNavigationState(
  view: CalendarViewMode,
  setViewPreference: (nextView: CalendarViewMode) => void,
) {
  const todayIso = useCalendarTodayIso();
  const [agendaState, dispatchAgenda] = useReducer(
    transitionCalendarAgendaState,
    todayIso,
    createInitialCalendarAgendaState,
  );
  const { anchorDate } = agendaState;
  const goNext = useCallback(
    () => dispatchAgenda({ delta: 1, type: "step", view }),
    [view],
  );
  const goPrev = useCallback(
    () => dispatchAgenda({ delta: -1, type: "step", view }),
    [view],
  );
  const goToday = useCallback(
    () => dispatchAgenda({ targetDate: localTodayIso(), type: "navigate" }),
    [],
  );
  const selectDate = useCallback(
    (dateIso: string) =>
      dispatchAgenda({ targetDate: dateIso, type: "navigate" }),
    [],
  );
  const setView = useCallback(
    (nextView: CalendarViewMode) => {
      if (nextView === "agenda" && view !== "agenda") {
        dispatchAgenda({ type: "enter-agenda" });
      }
      setViewPreference(nextView);
    },
    [setViewPreference, view],
  );
  return {
    agendaState,
    anchorDate,
    dispatchAgenda,
    goNext,
    goPrev,
    goToday,
    selectDate,
    setView,
    todayIso,
  };
}

function useAgendaInfiniteBinding(params: {
  readonly agendaState: CalendarAgendaState;
  readonly dispatchAgenda: ReturnType<
    typeof useCalendarNavigationState
  >["dispatchAgenda"];
  readonly queryState: CalendarQueryState;
}): CalendarAgendaInfiniteBinding {
  const { agendaState, dispatchAgenda, queryState } = params;
  const queryFailedRange =
    queryState.status === "error" ? queryState.failedRange : null;
  return useMemo(
    () => ({
      dispatchAgenda,
      loadedRange: queryState.loadedRange,
      queryFailedRange,
      queryStatus: queryState.status,
      state: agendaState,
    }),
    [
      agendaState,
      dispatchAgenda,
      queryFailedRange,
      queryState.loadedRange,
      queryState.status,
    ],
  );
}

function useCalendarRangeData(params: {
  readonly activeCategories: ReadonlyArray<DocumentCalendarCategory>;
  readonly folders: ReturnType<typeof useVisibleSearchFolders>;
  readonly navigation: ReturnType<typeof useCalendarNavigationState>;
  readonly preferences: CalendarDisplayPreferences;
  readonly refreshRevision: number;
}) {
  const {
    activeCategories,
    folders,
    navigation,
    preferences,
    refreshRevision,
  } = params;
  const requestedRange = useMemo(
    () =>
      preferences.view === "agenda"
        ? {
            rangeEnd: navigation.agendaState.rangeEnd,
            rangeStart: navigation.agendaState.rangeStart,
          }
        : computeCalendarVisibleRange(
            preferences.view,
            navigation.anchorDate,
            preferences.weekStartsOn,
          ),
    [
      navigation.agendaState.rangeEnd,
      navigation.agendaState.rangeStart,
      navigation.anchorDate,
      preferences.view,
      preferences.weekStartsOn,
    ],
  );
  const lastJumpIdRef = useRef(navigation.agendaState.jumpId);
  const [errorRetryCount, setErrorRetryCount] = useState(0);
  const queryState = useCalendarDataQuery({
    categories: activeCategories,
    containersReady: folders.containersReady,
    currentOrganizationId: folders.currentOrganizationId,
    domainScope: folders.domainScope,
    rangeEnd: requestedRange.rangeEnd,
    rangeStart: requestedRange.rangeStart,
    refreshRevision: refreshRevision + errorRetryCount,
    trashContainerIds: folders.trashContainerIds,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlotList: folders.visibleSystemSlotList,
  });
  useEffect(() => {
    const currentJumpId = navigation.agendaState.jumpId;
    if (lastJumpIdRef.current === currentJumpId) {
      return;
    }
    lastJumpIdRef.current = currentJumpId;
    if (queryState.status === "error") {
      setErrorRetryCount((count) => count + 1);
    }
  }, [navigation.agendaState.jumpId, queryState.status]);
  const visibleRange = useMemo(
    () =>
      resolveEffectiveRenderRange({
        agendaState: navigation.agendaState,
        loadedRange: queryState.loadedRange,
        requestedRange,
        view: preferences.view,
      }),
    [
      navigation.agendaState,
      preferences.view,
      queryState.loadedRange,
      requestedRange,
    ],
  );
  const agendaInfinite = useAgendaInfiniteBinding({
    agendaState: navigation.agendaState,
    dispatchAgenda: navigation.dispatchAgenda,
    queryState,
  });

  return { agendaInfinite, queryState, visibleRange };
}

function useCalendarModalState() {
  const [modal, dispatchModal] = useReducer(
    transitionCalendarModal,
    INITIAL_CALENDAR_MODAL_STATE,
  );
  const modalOpIdRef = useRef(0);
  const nextModalOpId = useCallback(() => {
    modalOpIdRef.current += 1;
    return modalOpIdRef.current;
  }, []);
  return { dispatchModal, modal, nextModalOpId };
}

export function useCalendarController() {
  const appData = useTearleadsRuntime();
  const { openMiniApp } = useMiniAppBusActions();
  const folders = useVisibleSearchFolders();
  const { backfillState, refreshRevision } = useCalendarIndexBackfill();
  const identityScope =
    appData.crypto.signingFingerprint ?? appData.auth.userId ?? "local";
  const prefActions = useCalendarPreferences(identityScope);
  const { preferences } = prefActions;
  const navigation = useCalendarNavigationState(
    preferences.view,
    prefActions.setView,
  );
  const { dispatchModal, modal, nextModalOpId } = useCalendarModalState();

  const activeCategories = useMemo(
    () => buildActiveCategories(preferences.overlays),
    [preferences.overlays],
  );
  const { agendaInfinite, queryState, visibleRange } = useCalendarRangeData({
    activeCategories,
    folders,
    navigation,
    preferences,
    refreshRevision,
  });
  const derived = useCalendarDerivedState({
    currentOrganizationId: folders.currentOrganizationId,
    hiddenCalendarIds: preferences.hiddenCalendarIds,
    items: queryState.items,
    nodesById: folders.nodesById,
    rangeEnd: visibleRange.rangeEnd,
    rangeStart: visibleRange.rangeStart,
    sources: queryState.sources,
    trashContainerIds: folders.trashContainerIds,
  });
  const search = useCalendarSearch({
    calendarColorByLocalId: derived.calendarColorByLocalId,
    categories: activeCategories,
    containersReady: folders.containersReady,
    currentOrganizationId: folders.currentOrganizationId,
    domainScope: folders.domainScope,
    hiddenCalendarIds: preferences.hiddenCalendarIds,
    refreshRevision,
    todayIso: navigation.todayIso,
    trashContainerIds: folders.trashContainerIds,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlotList: folders.visibleSystemSlotList,
  });

  useEffect(() => {
    dispatchModal({
      sourcesByLocalId: derived.sourcesByLocalId,
      type: "sources-changed",
    });
  }, [derived.sourcesByLocalId, dispatchModal]);

  const openDocumentInExplorer = useCallback(
    (containerId: string, localId: string) => {
      openMiniApp({
        appId: "explorer",
        pathSegments: ["containers", containerId, "documents", localId],
      });
    },
    [openMiniApp],
  );

  return {
    ...derived,
    ...prefActions,
    ...navigation,
    agendaInfinite,
    backfillState,
    dispatchModal,
    modal,
    nextModalOpId,
    openDocumentInExplorer,
    queryState,
    search,
    visibleRange,
  };
}

export type CalendarController = ReturnType<typeof useCalendarController>;
