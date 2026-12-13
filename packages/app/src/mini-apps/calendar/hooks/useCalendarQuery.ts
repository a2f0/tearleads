import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  type CalendarQueryScope,
  type DocumentCalendarCategory,
  type EngineClient,
  type EngineSliceParamsMap,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import { queryEngineCalendarData } from "../../../providers/engine/engineSearchAndCalendar";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  type CalendarQueryEvent,
  type CalendarQueryState,
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarQueryState,
} from "../model/calendarQueryMachine";
import {
  projectCalendarEngineSliceToQueryState,
  useCalendarEngineSlice,
} from "./useCalendarEngineSlice";

export const APP_CALENDAR_DOCUMENT_KINDS: ReadonlyArray<string> =
  APP_DOCUMENT_PROJECTOR_DEFINITIONS.filter(
    (definition) => definition.extractCalendarItems !== undefined,
  ).map((definition) => definition.kind);

interface CalendarDataQueryParams {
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
}

function runCalendarRangeQuery(input: {
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly currentOrganizationId: string | null;
  readonly dispatchQuery: Dispatch<CalendarQueryEvent>;
  readonly isCancelled: () => boolean;
  readonly logError: (message: string, error: unknown) => void;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly requestId: number;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly trashContainerIds: ReadonlyArray<string>;
  readonly visibleForeignSystemContainerNames: ReadonlyArray<string>;
  readonly visibleSystemSlotList: ReadonlyArray<string>;
}): void {
  const {
    categories,
    currentOrganizationId,
    dispatchQuery,
    isCancelled,
    logError,
    rangeEnd,
    rangeStart,
    requestId,
    tearleads,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  } = input;
  const scope: CalendarQueryScope = {
    includeTrash: false,
    kind: "global",
    trashContainerIds,
  };
  const shared = {
    currentOrganizationId,
    documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
    scope,
    visibleForeignSystemContainerNames,
    visibleSystemSlots: visibleSystemSlotList,
  };
  const requestedRange = { rangeEnd, rangeStart };

  void Promise.all([
    tearleads.containerContents.listCalendarSources(shared),
    tearleads.containerContents.queryCalendarItems({
      ...shared,
      categories,
      rangeEnd,
      rangeStart,
    }),
  ])
    .then(([sourceResult, itemResult]) => {
      if (isCancelled()) return;
      dispatchQuery({
        items: itemResult.items,
        range: requestedRange,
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
      if (isCancelled() || isDatabaseUnavailableError(error)) return;
      logError("Calendar: failed to query calendar data.", error);
      dispatchQuery({
        message: unknownErrorMessage(error),
        requestId,
        type: "fail",
      });
    });
}

function useLegacyCalendarDataQuery(
  params: CalendarDataQueryParams,
  engineActive: boolean,
) {
  const {
    categories,
    containersReady,
    currentOrganizationId,
    domainScope,
    rangeEnd,
    rangeStart,
    refreshRevision,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  } = params;
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const [queryState, dispatchQuery] = useReducer(
    transitionCalendarQueryState,
    INITIAL_CALENDAR_QUERY_STATE,
  );
  const requestIdRef = useRef(0);
  const lastScopeRef = useRef(domainScope);

  useEffect(() => {
    // Re-run whenever persisted document projections or explicit retries advance.
    void refreshRevision;
    if (engineActive) {
      return undefined;
    }
    let cancelled = false;
    const scopeChanged = lastScopeRef.current !== domainScope;
    if (scopeChanged) {
      lastScopeRef.current = domainScope;
    }
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    if (appData.infra.dbStatus !== "ready" || !containersReady) {
      dispatchQuery({ requestId, type: "reset" });
      return;
    }
    dispatchQuery({ requestId, type: scopeChanged ? "reset" : "start" });

    runCalendarRangeQuery({
      categories,
      currentOrganizationId,
      dispatchQuery,
      isCancelled: () => cancelled,
      logError: appData.util.logError,
      rangeEnd,
      rangeStart,
      requestId,
      tearleads,
      trashContainerIds,
      visibleForeignSystemContainerNames,
      visibleSystemSlotList,
    });

    return () => {
      cancelled = true;
    };
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    categories,
    containersReady,
    currentOrganizationId,
    domainScope,
    engineActive,
    rangeEnd,
    rangeStart,
    refreshRevision,
    tearleads,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  ]);

  return queryState;
}

function useDetailedEngineCalendarQuery(
  params: CalendarDataQueryParams,
  engineClient: EngineClient | null,
  sliceRevision: number,
): CalendarQueryState | null {
  const {
    categories,
    currentOrganizationId,
    rangeEnd,
    rangeStart,
    refreshRevision,
    trashContainerIds,
    visibleSystemSlotList,
  } = params;
  const [detailedState, setDetailedState] = useState<CalendarQueryState | null>(
    null,
  );
  const requestIdRef = useRef(0);

  useEffect(() => {
    void refreshRevision;
    void sliceRevision;
    if (!engineClient) {
      setDetailedState(null);
      return;
    }
    let cancelled = false;
    const requestId = ++requestIdRef.current;
    void queryEngineCalendarData(engineClient, {
      categories,
      currentOrganizationId,
      documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
      rangeEnd,
      rangeStart,
      scope: {
        includeTrash: false,
        kind: "global",
        trashContainerIds,
      },
      visibleSystemSlots: visibleSystemSlotList,
    })
      .then((result) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        if (!result) {
          setDetailedState(null);
          return;
        }
        setDetailedState({
          items: result.items,
          loadedRange: { rangeEnd, rangeStart },
          requestId: sliceRevision > 0 ? sliceRevision : requestId,
          sources: result.sources,
          status: "ready",
          unhydratedDocumentCount: result.unhydratedDocumentCount,
        });
      })
      .catch(() => {
        if (!cancelled && requestId === requestIdRef.current) {
          setDetailedState(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    categories,
    currentOrganizationId,
    engineClient,
    rangeEnd,
    rangeStart,
    refreshRevision,
    sliceRevision,
    trashContainerIds,
    visibleSystemSlotList,
  ]);

  return engineClient ? detailedState : null;
}

/**
 * Queries visible calendar sources and items for the active range, discarding
 * stale completions via request ids and cancelling cleanly on unmount or
 * superseded requests.
 */
export function useCalendarDataQuery(params: CalendarDataQueryParams) {
  const { categories, rangeEnd, rangeStart } = params;
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const calendarSliceParams = useMemo<EngineSliceParamsMap["calendar"]>(
    () => ({ endDate: rangeEnd, startDate: rangeStart }),
    [rangeEnd, rangeStart],
  );
  const engineSlice = useCalendarEngineSlice(calendarSliceParams);
  const queryState = useLegacyCalendarDataQuery(params, engineSlice !== null);
  const sliceRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : 0;
  const detailedEngineState = useDetailedEngineCalendarQuery(
    params,
    engineClient,
    sliceRevision,
  );
  const engineQueryState = useMemo(
    () =>
      engineSlice === null
        ? null
        : projectCalendarEngineSliceToQueryState(engineSlice, categories),
    [categories, engineSlice],
  );

  return detailedEngineState ?? engineQueryState ?? queryState;
}
