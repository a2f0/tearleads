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
  ALL_CALENDAR_DATES_RANGE,
  type CalendarAgendaState,
  createInitialCalendarAgendaState,
  transitionCalendarAgendaState,
} from "../model/calendarAgendaMachine";
import {
  buildCalendarAgendaModel,
  type CalendarAgendaModel,
} from "../model/calendarAgendaModel";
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

function useCalendarDayProjection(params: {
  readonly agendaState: CalendarAgendaState;
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly items: CalendarQueryState["items"];
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly todayIso: string;
  readonly view: CalendarViewMode;
}) {
  const {
    agendaState,
    hiddenCalendarIds,
    items,
    rangeEnd,
    rangeStart,
    sources,
    todayIso,
    view,
  } = params;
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
  const agendaModel = useMemo<CalendarAgendaModel | null>(
    () =>
      view === "agenda"
        ? buildCalendarAgendaModel({
            calendarColorByLocalId,
            horizonEnd: agendaState.horizonEnd,
            horizonStart: agendaState.horizonStart,
            items: visibleItems,
            todayIso,
          })
        : null,
    [
      agendaState.horizonEnd,
      agendaState.horizonStart,
      calendarColorByLocalId,
      todayIso,
      view,
      visibleItems,
    ],
  );
  const entriesByDay = useMemo(
    () =>
      agendaModel
        ? agendaModel.entriesByDay
        : buildCalendarDayEntries({
            calendarColorByLocalId,
            items: visibleItems,
            rangeEnd,
            rangeStart,
          }),
    [agendaModel, calendarColorByLocalId, rangeEnd, rangeStart, visibleItems],
  );
  return { agendaModel, entriesByDay, hiddenCalendarSet };
}

function useCalendarDerivedState(params: {
  readonly agendaState: CalendarAgendaState;
  readonly currentOrganizationId: string | null;
  readonly hiddenCalendarIds: ReadonlyArray<string>;
  readonly items: CalendarQueryState["items"];
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly sources: ReadonlyArray<CalendarSourceRow>;
  readonly todayIso: string;
  readonly trashContainerIds: ReadonlyArray<string>;
  readonly view: CalendarViewMode;
}) {
  const { currentOrganizationId, nodesById, sources, trashContainerIds } =
    params;
  const projection = useCalendarDayProjection(params);
  const sourcesByLocalId = useMemo(
    () => new Map(sources.map((source) => [source.localId, source])),
    [sources],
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
    ...projection,
    defaultFolderId: writableFolders.defaultFolderId,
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
  readonly agendaModel: CalendarAgendaModel | null;
  readonly agendaState: CalendarAgendaState;
  readonly dispatchAgenda: ReturnType<
    typeof useCalendarNavigationState
  >["dispatchAgenda"];
  readonly queryState: CalendarQueryState;
}): CalendarAgendaInfiniteBinding {
  const { agendaModel, agendaState, dispatchAgenda, queryState } = params;
  const isAllEventsLoaded =
    queryState.loadedRange !== null &&
    queryState.loadedRange.rangeStart === ALL_CALENDAR_DATES_RANGE.rangeStart &&
    queryState.loadedRange.rangeEnd === ALL_CALENDAR_DATES_RANGE.rangeEnd;
  const canExtendBackward = agendaModel?.canExtendBackward ?? false;
  const canExtendForward = agendaModel?.canExtendForward ?? false;
  const effectiveHorizonEnd =
    agendaModel?.effectiveHorizonEnd ?? agendaState.horizonEnd;
  const effectiveHorizonStart =
    agendaModel?.effectiveHorizonStart ?? agendaState.horizonStart;

  return useMemo(
    () => ({
      canExtendBackward,
      canExtendForward,
      dispatchAgenda,
      effectiveHorizonEnd,
      effectiveHorizonStart,
      isAllEventsLoaded,
      state: agendaState,
    }),
    [
      agendaState,
      canExtendBackward,
      canExtendForward,
      dispatchAgenda,
      effectiveHorizonEnd,
      effectiveHorizonStart,
      isAllEventsLoaded,
    ],
  );
}

function useCalendarRangeQuery(params: {
  readonly folders: ReturnType<typeof useVisibleSearchFolders>;
  readonly navigation: ReturnType<typeof useCalendarNavigationState>;
  readonly preferences: CalendarDisplayPreferences;
  readonly refreshRevision: number;
}) {
  const { folders, navigation, preferences, refreshRevision } = params;
  const visibleRange = useMemo(
    () =>
      computeCalendarVisibleRange(
        preferences.view,
        navigation.anchorDate,
        preferences.weekStartsOn,
      ),
    [navigation.anchorDate, preferences.view, preferences.weekStartsOn],
  );
  const activeCategories = useMemo(
    () => buildActiveCategories(preferences.overlays),
    [preferences.overlays],
  );
  const queryState = useCalendarDataQuery({
    categories: activeCategories,
    containersReady: folders.containersReady,
    currentOrganizationId: folders.currentOrganizationId,
    domainScope: folders.domainScope,
    jumpId: navigation.agendaState.jumpId,
    rangeEnd: visibleRange.rangeEnd,
    rangeStart: visibleRange.rangeStart,
    refreshRevision,
    trashContainerIds: folders.trashContainerIds,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlotList: folders.visibleSystemSlotList,
  });
  return { queryState, visibleRange };
}

export function useCalendarController() {
  const appData = useTearleadsRuntime();
  const { openMiniApp } = useMiniAppBusActions();
  const folders = useVisibleSearchFolders();
  const { backfillState, refreshRevision } = useCalendarIndexBackfill();

  const identityScope =
    appData.crypto.signingFingerprint ?? appData.auth.userId ?? "local";
  const { setView: setViewPreference, ...restPrefActions } =
    useCalendarPreferences(identityScope);
  const { preferences } = restPrefActions;
  const navigation = useCalendarNavigationState(
    preferences.view,
    setViewPreference,
  );
  const [modal, dispatchModal] = useReducer(
    transitionCalendarModal,
    INITIAL_CALENDAR_MODAL_STATE,
  );
  const modalOpIdRef = useRef(0);
  const nextModalOpId = useCallback(() => {
    modalOpIdRef.current += 1;
    return modalOpIdRef.current;
  }, []);

  const { queryState, visibleRange } = useCalendarRangeQuery({
    folders,
    navigation,
    preferences,
    refreshRevision,
  });
  const { agendaModel, ...derived } = useCalendarDerivedState({
    agendaState: navigation.agendaState,
    currentOrganizationId: folders.currentOrganizationId,
    hiddenCalendarIds: preferences.hiddenCalendarIds,
    items: queryState.items,
    nodesById: folders.nodesById,
    rangeEnd: visibleRange.rangeEnd,
    rangeStart: visibleRange.rangeStart,
    sources: queryState.sources,
    todayIso: navigation.todayIso,
    trashContainerIds: folders.trashContainerIds,
    view: preferences.view,
  });
  const agendaInfinite = useAgendaInfiniteBinding({
    agendaModel,
    agendaState: navigation.agendaState,
    dispatchAgenda: navigation.dispatchAgenda,
    queryState,
  });

  useEffect(() => {
    dispatchModal({
      sourcesByLocalId: derived.sourcesByLocalId,
      type: "sources-changed",
    });
  }, [derived.sourcesByLocalId]);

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
    ...restPrefActions,
    ...navigation,
    agendaInfinite,
    backfillState,
    dispatchModal,
    modal,
    nextModalOpId,
    openDocumentInExplorer,
    queryState,
    visibleRange,
  };
}

export type CalendarController = ReturnType<typeof useCalendarController>;
