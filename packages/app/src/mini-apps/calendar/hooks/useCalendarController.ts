import type {
  CalendarItemRow,
  CalendarSourceRow,
  ContainerNode,
  DocumentCalendarCategory,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import { useDocumentIndex } from "../../../stores/device-first/useDocumentIndex";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import {
  buildSortedContainerSelectOptions,
  type ContainerSelectOption,
} from "../../shared/containers/containerTreeModel";
import { useVisibleSearchFolders } from "../../shared/search/useVisibleSearchFolders";
import { useCalendarItemRoute } from "../item/useCalendarItemRoute";
import { useCalendarOpenItem } from "../item/useCalendarOpenItem";
import type {
  CalendarAgendaEvent,
  CalendarAgendaState,
} from "../model/calendarAgendaMachine";
import {
  buildCalendarAgendaModel,
  type CalendarAgendaModel,
} from "../model/calendarAgendaModel";
import {
  findReadOnlyEditedEvent,
  INITIAL_CALENDAR_MODAL_STATE,
  transitionCalendarModal,
} from "../model/calendarModalMachine";
import type {
  CalendarDisplayPreferences,
  CalendarViewMode,
} from "../model/calendarPreferences";
import type { CalendarQueryState } from "../model/calendarQueryMachine";
import { ALL_CALENDAR_DATES_RANGE } from "../model/calendarRange";
import {
  buildCalendarDayEntries,
  computeCalendarVisibleRange,
  partitionCalendarSources,
} from "../model/calendarViewModel";
import { useCalendarSearch } from "../search/useCalendarSearch";
import type { CalendarAgendaInfiniteBinding } from "./useCalendarAgendaScroll";
import {
  useCalendarAgendaReducer,
  useCalendarNavigationActions,
} from "./useCalendarNavigation";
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
            items: visibleItems,
            todayIso,
            windowCenterDate: agendaState.windowCenterDate,
          })
        : null,
    [
      agendaState.windowCenterDate,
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
  return {
    agendaModel,
    calendarColorByLocalId,
    entriesByDay,
    hiddenCalendarSet,
  };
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

const EMPTY_AGENDA_DAYS: CalendarAgendaInfiniteBinding["days"] = [];

function useAgendaInfiniteBinding(params: {
  readonly agendaModel: CalendarAgendaModel | null;
  readonly agendaState: CalendarAgendaState;
  readonly dispatchAgenda: Dispatch<CalendarAgendaEvent>;
  readonly queryState: CalendarQueryState;
}): CalendarAgendaInfiniteBinding {
  const { agendaModel, agendaState, dispatchAgenda, queryState } = params;
  const isAllEventsLoaded =
    queryState.loadedRange !== null &&
    queryState.loadedRange.rangeStart === ALL_CALENDAR_DATES_RANGE.rangeStart &&
    queryState.loadedRange.rangeEnd === ALL_CALENDAR_DATES_RANGE.rangeEnd;
  const days = agendaModel?.days ?? EMPTY_AGENDA_DAYS;
  const hasEarlierDays = agendaModel?.hasEarlierDays ?? false;
  const hasLaterDays = agendaModel?.hasLaterDays ?? false;

  return useMemo(
    () => ({
      days,
      dispatchAgenda,
      hasEarlierDays,
      hasLaterDays,
      isAllEventsLoaded,
      state: agendaState,
    }),
    [
      agendaState,
      days,
      dispatchAgenda,
      hasEarlierDays,
      hasLaterDays,
      isAllEventsLoaded,
    ],
  );
}

function useCalendarRangeQuery(params: {
  readonly activeCategories: ReadonlyArray<DocumentCalendarCategory>;
  readonly anchorDate: string;
  readonly folders: ReturnType<typeof useVisibleSearchFolders>;
  readonly preferences: CalendarDisplayPreferences;
  readonly refreshRevision: number;
}) {
  const {
    activeCategories,
    anchorDate,
    folders,
    preferences,
    refreshRevision,
  } = params;
  const visibleRange = useMemo(
    () =>
      computeCalendarVisibleRange(
        preferences.view,
        anchorDate,
        preferences.weekStartsOn,
      ),
    [anchorDate, preferences.view, preferences.weekStartsOn],
  );
  const queryState = useCalendarDataQuery({
    categories: activeCategories,
    containersReady: folders.containersReady,
    currentOrganizationId: folders.currentOrganizationId,
    domainScope: folders.domainScope,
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

function useCalendarQueryErrorSync(params: {
  readonly dispatchAgenda: Dispatch<CalendarAgendaEvent>;
  readonly queryState: CalendarQueryState;
}): void {
  const { dispatchAgenda, queryState } = params;
  const lastFailedRequestIdRef = useRef(0);
  useEffect(() => {
    if (
      queryState.status === "error" &&
      queryState.requestId !== lastFailedRequestIdRef.current
    ) {
      lastFailedRequestIdRef.current = queryState.requestId;
      dispatchAgenda({ type: "query-failed" });
    }
  }, [dispatchAgenda, queryState.requestId, queryState.status]);
}

function useCalendarOpenInExplorer() {
  const { openMiniApp } = useMiniAppBusActions();
  return useCallback(
    (containerId: string, localId: string) => {
      openMiniApp({
        appId: "explorer",
        pathSegments: ["containers", containerId, "documents", localId],
      });
    },
    [openMiniApp],
  );
}

export function useCalendarModalState(
  sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>,
  sourcesReady: boolean,
  viewItem: (item: CalendarItemRow, occurrenceDate: string) => void,
) {
  const [modal, dispatchModal] = useReducer(
    transitionCalendarModal,
    INITIAL_CALENDAR_MODAL_STATE,
  );
  const modalOpIdRef = useRef(0);
  const nextModalOpId = useCallback(() => {
    modalOpIdRef.current += 1;
    return modalOpIdRef.current;
  }, []);
  /** An event that can no longer be edited closes its form and shows instead. */
  const showReadOnlyEvent = useEffectEvent(() => {
    const edited = findReadOnlyEditedEvent(modal, sourcesByLocalId);
    if (edited) viewItem(edited.item, edited.occurrenceDate);
  });
  useEffect(() => {
    if (!sourcesReady) return;
    showReadOnlyEvent();
    dispatchModal({ sourcesByLocalId, type: "sources-changed" });
  }, [sourcesByLocalId, sourcesReady]);
  return { dispatchModal, modal, nextModalOpId };
}

/** The item open in the calendar's place, and the dialog open over it. */
function useCalendarItemState({
  sourcesByLocalId,
  ...shown
}: Omit<Parameters<typeof useCalendarOpenItem>[0], "itemRoute"> & {
  readonly sourcesByLocalId: ReadonlyMap<string, CalendarSourceRow>;
}) {
  const itemRoute = useCalendarItemRoute();
  const openItemState = useCalendarOpenItem({ ...shown, itemRoute });
  const modalState = useCalendarModalState(
    sourcesByLocalId,
    shown.queryState.sourcesAuthoritative,
    openItemState.viewItem,
  );
  return { ...modalState, ...openItemState };
}

export function useCalendarController() {
  const appData = useTearleadsRuntime();
  const openDocumentInExplorer = useCalendarOpenInExplorer();
  const folders = useVisibleSearchFolders();
  const { revision: refreshRevision, state: backfillState } =
    useDocumentIndex("calendar");
  const [retryNonce, setRetryNonce] = useState(0);
  const bumpRetryNonce = useCallback(() => setRetryNonce((n) => n + 1), []);
  const identityScope =
    appData.crypto.signingFingerprint ?? appData.auth.userId ?? "local";
  const { setView: setViewPreference, ...restPrefActions } =
    useCalendarPreferences(identityScope);
  const { preferences } = restPrefActions;
  const agenda = useCalendarAgendaReducer();
  const activeCategories = useMemo(
    () => buildActiveCategories(preferences.overlays),
    [preferences.overlays],
  );

  const { queryState, visibleRange } = useCalendarRangeQuery({
    activeCategories,
    anchorDate: agenda.anchorDate,
    folders,
    preferences,
    refreshRevision: refreshRevision + retryNonce,
  });
  useCalendarQueryErrorSync({
    dispatchAgenda: agenda.dispatchAgenda,
    queryState,
  });
  const navActions = useCalendarNavigationActions({
    dispatchAgenda: agenda.dispatchAgenda,
    isQueryError: queryState.status === "error",
    onRetryQuery: bumpRetryNonce,
    setViewPreference,
    view: preferences.view,
  });
  const { agendaModel, ...derived } = useCalendarDerivedState({
    agendaState: agenda.agendaState,
    currentOrganizationId: folders.currentOrganizationId,
    hiddenCalendarIds: preferences.hiddenCalendarIds,
    items: queryState.items,
    nodesById: folders.nodesById,
    rangeEnd: visibleRange.rangeEnd,
    rangeStart: visibleRange.rangeStart,
    sources: queryState.sources,
    todayIso: agenda.todayIso,
    trashContainerIds: folders.trashContainerIds,
    view: preferences.view,
  });
  const itemState = useCalendarItemState({
    dispatchAgenda: agenda.dispatchAgenda,
    indexStatus: backfillState.status,
    queryState,
    sourcesByLocalId: derived.sourcesByLocalId,
    view: preferences.view,
    visibleRange,
  });
  const agendaInfinite = useAgendaInfiniteBinding({
    agendaModel,
    agendaState: agenda.agendaState,
    dispatchAgenda: agenda.dispatchAgenda,
    queryState,
  });
  const search = useCalendarSearch({
    ...folders,
    calendarColorByLocalId: derived.calendarColorByLocalId,
    categories: activeCategories,
    hiddenCalendarIds: preferences.hiddenCalendarIds,
    refreshRevision,
    todayIso: agenda.todayIso,
  });

  return {
    ...derived,
    ...restPrefActions,
    ...agenda,
    ...navActions,
    ...itemState,
    agendaInfinite,
    backfillState,
    openDocumentInExplorer,
    queryState,
    search,
    visibleRange,
  };
}

export type CalendarController = ReturnType<typeof useCalendarController>;
