import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  type CalendarQueryScope,
  type DocumentCalendarCategory,
  type DomainScope,
  type EngineClient,
  type EngineSliceParamsMap,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import { type Dispatch, useEffect, useMemo, useReducer, useRef } from "react";
import { queryEngineCalendarData } from "../../../providers/engine/search/engineSearchAndCalendar";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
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
    (definition) => definition.hasCalendarItems === true,
  ).map((definition) => definition.kind);

interface CalendarDataQueryParams {
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly domainScope: DomainScope;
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

interface EngineCalendarScope {
  readonly currentOrganizationId: string | null;
  readonly domainScope: DomainScope;
  readonly engineClient: EngineClient | null;
}

interface EngineCalendarQueryMachineState {
  readonly query: CalendarQueryState;
  readonly scope: EngineCalendarScope;
  readonly support: "supported" | "unknown" | "unsupported";
}

type EngineCalendarQueryMachineEvent =
  | {
      readonly requestId: number;
      readonly scope: EngineCalendarScope;
      readonly type: "begin";
    }
  | {
      readonly requestId: number;
      readonly scope: EngineCalendarScope;
      readonly type: "reset";
    }
  | {
      readonly event: Extract<
        CalendarQueryEvent,
        { readonly type: "fail" | "succeed" }
      >;
      readonly type: "settle";
    }
  | {
      readonly requestId: number;
      readonly type: "unsupported";
    };

function isSameEngineCalendarScope(
  left: EngineCalendarScope,
  right: EngineCalendarScope,
): boolean {
  return (
    left.engineClient === right.engineClient &&
    left.domainScope === right.domainScope &&
    left.currentOrganizationId === right.currentOrganizationId
  );
}

function resolveSupportAfterScope(
  current: EngineCalendarQueryMachineState["support"],
  prevClient: EngineClient | null,
  nextClient: EngineClient | null,
): EngineCalendarQueryMachineState["support"] {
  if (nextClient === null) return "unsupported";
  return prevClient !== nextClient ? "unknown" : current;
}

function transitionEngineCalendarQueryState(
  state: EngineCalendarQueryMachineState,
  event: EngineCalendarQueryMachineEvent,
): EngineCalendarQueryMachineState {
  switch (event.type) {
    case "reset":
      return {
        query: transitionCalendarQueryState(state.query, {
          requestId: event.requestId,
          type: "reset",
        }),
        scope: event.scope,
        support: resolveSupportAfterScope(
          state.support,
          state.scope.engineClient,
          event.scope.engineClient,
        ),
      };
    case "begin": {
      const scopeChanged = !isSameEngineCalendarScope(state.scope, event.scope);
      return {
        query: transitionCalendarQueryState(state.query, {
          requestId: event.requestId,
          type: scopeChanged ? "reset" : "start",
        }),
        scope: event.scope,
        support: resolveSupportAfterScope(
          state.support,
          state.scope.engineClient,
          event.scope.engineClient,
        ),
      };
    }
    case "unsupported":
      if (event.requestId !== state.query.requestId) return state;
      return {
        query: transitionCalendarQueryState(state.query, {
          requestId: event.requestId,
          type: "reset",
        }),
        scope: state.scope,
        support: "unsupported",
      };
    case "settle":
      if (event.event.requestId !== state.query.requestId) return state;
      return {
        query: transitionCalendarQueryState(state.query, event.event),
        scope: state.scope,
        // Both `"succeed"` and `"fail"` confirm the engine handles detailed
        // calendar queries (an unsupported transport settles via `"unsupported"`),
        // so transient query failures surface instead of silently falling back.
        support: "supported",
      };
  }
}

function runEngineCalendarRangeQuery(input: {
  readonly dispatch: Dispatch<EngineCalendarQueryMachineEvent>;
  readonly engineClient: EngineClient;
  readonly isCancelled: () => boolean;
  readonly logError: (message: string, error: unknown) => void;
  readonly params: CalendarDataQueryParams;
  readonly requestId: number;
}): void {
  const { dispatch, engineClient, isCancelled, logError, params, requestId } =
    input;
  const { rangeEnd, rangeStart } = params;
  void queryEngineCalendarData(engineClient, {
    categories: params.categories,
    currentOrganizationId: params.currentOrganizationId,
    documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
    rangeEnd,
    rangeStart,
    scope: {
      includeTrash: false,
      kind: "global",
      trashContainerIds: params.trashContainerIds,
    },
    visibleForeignSystemContainerNames:
      params.visibleForeignSystemContainerNames,
    visibleSystemSlots: params.visibleSystemSlotList,
  })
    .then((result) => {
      if (isCancelled()) return;
      if (!result) {
        dispatch({ requestId, type: "unsupported" });
        return;
      }
      dispatch({
        event: {
          items: result.items,
          range: { rangeEnd, rangeStart },
          requestId,
          sources: result.sources,
          type: "succeed",
          unhydratedDocumentCount: result.unhydratedDocumentCount,
        },
        type: "settle",
      });
    })
    .catch((error: unknown) => {
      if (isCancelled()) return;
      if (isDatabaseUnavailableError(error)) {
        dispatch({ requestId, type: "unsupported" });
        return;
      }
      logError("Calendar: failed to query calendar data from engine.", error);
      dispatch({
        event: {
          message: unknownErrorMessage(error),
          requestId,
          type: "fail",
        },
        type: "settle",
      });
    });
}

function useDetailedEngineCalendarQuery(
  params: CalendarDataQueryParams,
  engineClient: EngineClient | null,
  sliceRevision: number,
): EngineCalendarQueryMachineState {
  const appData = useTearleadsRuntime();
  const [machineState, dispatch] = useReducer(
    transitionEngineCalendarQueryState,
    {
      query: INITIAL_CALENDAR_QUERY_STATE,
      scope: {
        currentOrganizationId: params.currentOrganizationId,
        domainScope: params.domainScope,
        engineClient,
      },
      support: engineClient ? "unknown" : "unsupported",
    },
  );
  const requestIdRef = useRef(0);
  const latestParamsRef = useRef(params);
  latestParamsRef.current = params;

  useEffect(() => {
    void params.refreshRevision;
    void sliceRevision;
    void params.categories;
    void params.rangeEnd;
    void params.rangeStart;
    void params.trashContainerIds;
    void params.visibleForeignSystemContainerNames;
    void params.visibleSystemSlotList;
    let cancelled = false;
    const scope: EngineCalendarScope = {
      currentOrganizationId: params.currentOrganizationId,
      domainScope: params.domainScope,
      engineClient,
    };
    const requestId = ++requestIdRef.current;
    if (
      !engineClient ||
      appData.infra.dbStatus !== "ready" ||
      !params.containersReady
    ) {
      dispatch({ requestId, scope, type: "reset" });
      return undefined;
    }
    dispatch({ requestId, scope, type: "begin" });
    runEngineCalendarRangeQuery({
      dispatch,
      engineClient,
      isCancelled: () => cancelled,
      logError: appData.util.logError,
      params: latestParamsRef.current,
      requestId,
    });
    return () => {
      cancelled = true;
    };
  }, [
    appData.infra.dbStatus,
    appData.util.logError,
    engineClient,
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
    sliceRevision,
  ]);

  return machineState;
}

/**
 * Queries visible calendar sources and items for the active range, discarding
 * stale completions via request ids and cancelling cleanly on unmount or
 * superseded requests.
 */
export function useCalendarDataQuery(params: CalendarDataQueryParams) {
  const { categories, rangeEnd, rangeStart } = params;
  const engineClient = useIdentityEngineClient();
  const calendarSliceParams = useMemo<EngineSliceParamsMap["calendar"]>(
    () => ({ endDate: rangeEnd, startDate: rangeStart }),
    [rangeEnd, rangeStart],
  );
  const engineSlice = useCalendarEngineSlice(calendarSliceParams);
  const queryState = useLegacyCalendarDataQuery(params, engineSlice !== null);
  const sliceRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : 0;
  const detailedEngine = useDetailedEngineCalendarQuery(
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

  if (engineClient !== null && detailedEngine.support === "supported") {
    return detailedEngine.query;
  }
  return engineQueryState ?? queryState;
}
