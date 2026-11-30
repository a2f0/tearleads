import type {
  CalendarSourceRow,
  ContainerNode,
  DocumentCalendarCategory,
} from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { localTodayIso } from "../../../document-types/calendar/calendarRecurrence";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../../document-types/projectors";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import {
  buildSortedContainerSelectOptions,
  type ContainerSelectOption,
} from "../../shared/containers/containerTreeModel";
import { useVisibleSearchFolders } from "../../shared/search/useVisibleSearchFolders";
import {
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarQueryState,
} from "../model/calendarBackfillMachine";
import {
  INITIAL_CALENDAR_MODAL_STATE,
  transitionCalendarModal,
} from "../model/calendarModalMachine";
import {
  type CalendarDisplayPreferences,
  type CalendarOverlayCategory,
  type CalendarViewMode,
  type CalendarWeekStart,
  ensureCalendarVisible,
  loadCalendarPreferences,
  saveCalendarPreferences,
  toggleHiddenCalendarId,
  toggleOverlayPreference,
} from "../model/calendarPreferences";
import {
  buildCalendarDayEntries,
  computeCalendarVisibleRange,
  partitionCalendarSources,
  stepCalendarAnchorDate,
} from "../model/calendarViewModel";
import { useCalendarIndexBackfill } from "./useCalendarIndexBackfill";

const APP_CALENDAR_DOCUMENT_KINDS: ReadonlyArray<string> =
  APP_DOCUMENT_PROJECTOR_DEFINITIONS.filter(
    (definition) => definition.extractCalendarItems !== undefined,
  ).map((definition) => definition.kind);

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

function useIdentityCalendarPreferences(identityScope: string) {
  const [preferences, setPreferences] = useState<CalendarDisplayPreferences>(
    () => loadCalendarPreferences(identityScope),
  );
  const lastScopeRef = useRef(identityScope);

  useEffect(() => {
    if (lastScopeRef.current !== identityScope) {
      lastScopeRef.current = identityScope;
      setPreferences(loadCalendarPreferences(identityScope));
    }
  }, [identityScope]);

  const updatePreferences = useCallback(
    (
      updater: (
        current: CalendarDisplayPreferences,
      ) => CalendarDisplayPreferences,
    ) => {
      setPreferences((current) => {
        const next = updater(current);
        if (next !== current) {
          saveCalendarPreferences(identityScope, next);
        }
        return next;
      });
    },
    [identityScope],
  );

  return { preferences, updatePreferences };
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

function useCalendarDataQuery(params: {
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly domainScope: unknown;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly refreshRevision: number;
  readonly trashContainerIds: ReadonlyArray<string>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlotList: ReadonlyArray<string>;
}) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const [queryState, dispatchQuery] = useReducer(
    transitionCalendarQueryState,
    INITIAL_CALENDAR_QUERY_STATE,
  );
  const requestIdRef = useRef(0);
  const lastScopeRef = useRef(params.domainScope);

  useEffect(() => {
    const scopeChanged = lastScopeRef.current !== params.domainScope;
    if (scopeChanged) {
      lastScopeRef.current = params.domainScope;
    }
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    if (appData.infra.dbStatus !== "ready" || !params.containersReady) {
      dispatchQuery({ requestId, type: "reset" });
      return;
    }
    dispatchQuery({ requestId, type: scopeChanged ? "reset" : "start" });

    const scope = {
      excludedContainerIds: params.trashContainerIds,
      kind: "global" as const,
    };
    const shared = {
      currentOrganizationId: params.currentOrganizationId,
      documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
      scope,
      visibleForeignSystemContainerNames:
        params.visibleForeignSystemContainerNames,
      visibleSystemSlots: params.visibleSystemSlotList,
    };

    void Promise.all([
      tearleads.containerContents.listCalendarSources(shared),
      tearleads.containerContents.queryCalendarItems({
        ...shared,
        categories: params.categories,
        rangeEnd: params.rangeEnd,
        rangeStart: params.rangeStart,
      }),
    ])
      .then(([sourceResult, itemResult]) => {
        dispatchQuery({
          items: itemResult.items,
          requestId,
          sources: sourceResult.sources,
          type: "succeed",
          unhydratedDocumentCount: Math.max(
            sourceResult.unhydratedDocumentCount,
            itemResult.unhydratedDocumentCount,
          ),
        });
      })
      .catch((error) => {
        appData.util.logError(
          "Calendar: failed to query calendar data.",
          error,
        );
        dispatchQuery({
          message: unknownErrorMessage(error),
          requestId,
          type: "fail",
        });
      });
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    params.categories,
    params.containersReady,
    params.currentOrganizationId,
    params.domainScope,
    params.rangeEnd,
    params.rangeStart,
    params.refreshRevision,
    params.trashContainerIds,
    params.visibleForeignSystemContainerNames,
    params.visibleSystemSlotList,
    tearleads,
  ]);

  return queryState;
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

function useCalendarPreferencesActions(identityScope: string) {
  const { preferences, updatePreferences } =
    useIdentityCalendarPreferences(identityScope);
  const { pathSegments, setPathSegments } = useMiniAppRouteSegments("calendar");

  // Focus a specific calendar when opened via "Open in Calendar" route.
  useEffect(() => {
    if (pathSegments[0] === "calendars" && pathSegments[1]) {
      const targetId = pathSegments[1];
      updatePreferences((current) => ensureCalendarVisible(current, targetId));
      setPathSegments([], { replace: true });
    }
  }, [pathSegments, setPathSegments, updatePreferences]);

  const setView = useCallback(
    (view: CalendarViewMode) =>
      updatePreferences((current) =>
        current.view === view ? current : { ...current, view },
      ),
    [updatePreferences],
  );
  const setWeekStartsOn = useCallback(
    (weekStartsOn: CalendarWeekStart) =>
      updatePreferences((current) =>
        current.weekStartsOn === weekStartsOn
          ? current
          : { ...current, weekStartsOn },
      ),
    [updatePreferences],
  );
  const toggleCalendarVisibility = useCallback(
    (calendarLocalId: string) =>
      updatePreferences((current) =>
        toggleHiddenCalendarId(current, calendarLocalId),
      ),
    [updatePreferences],
  );
  const toggleOverlay = useCallback(
    (category: CalendarOverlayCategory) =>
      updatePreferences((current) =>
        toggleOverlayPreference(current, category),
      ),
    [updatePreferences],
  );

  return {
    preferences,
    setView,
    setWeekStartsOn,
    toggleCalendarVisibility,
    toggleOverlay,
  };
}

function useCalendarNavigationState(view: CalendarViewMode) {
  const todayIso = localTodayIso();
  const [anchorDate, setAnchorDate] = useState<string>(todayIso);
  const goNext = useCallback(
    () => setAnchorDate((current) => stepCalendarAnchorDate(view, current, 1)),
    [view],
  );
  const goPrev = useCallback(
    () => setAnchorDate((current) => stepCalendarAnchorDate(view, current, -1)),
    [view],
  );
  const goToday = useCallback(() => setAnchorDate(localTodayIso()), []);
  const selectDate = useCallback(
    (dateIso: string) => setAnchorDate(dateIso),
    [],
  );
  return { anchorDate, goNext, goPrev, goToday, selectDate, todayIso };
}

export function useCalendarController() {
  const appData = useTearleadsRuntime();
  const { openMiniApp } = useMiniAppBusActions();
  const folders = useVisibleSearchFolders();
  const { backfillState, refreshRevision } = useCalendarIndexBackfill();

  const identityScope =
    appData.crypto.signingFingerprint ?? appData.auth.userId ?? "local";
  const prefActions = useCalendarPreferencesActions(identityScope);
  const { preferences } = prefActions;
  const navigation = useCalendarNavigationState(preferences.view);
  const [modal, dispatchModal] = useReducer(
    transitionCalendarModal,
    INITIAL_CALENDAR_MODAL_STATE,
  );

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
    rangeEnd: visibleRange.rangeEnd,
    rangeStart: visibleRange.rangeStart,
    refreshRevision,
    trashContainerIds: folders.trashContainerIds,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlotList: folders.visibleSystemSlotList,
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
    ...navigation,
    ...prefActions,
    backfillState,
    dispatchModal,
    modal,
    openDocumentInExplorer,
    queryState,
    visibleRange,
  };
}

export type CalendarController = ReturnType<typeof useCalendarController>;
