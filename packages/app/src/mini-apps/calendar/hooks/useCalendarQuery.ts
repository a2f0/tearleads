import {
  type DocumentCalendarCategory,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type MutableRefObject,
  useEffect,
  useReducer,
  useRef,
} from "react";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../../document-types/projectors";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  type CalendarQueryEvent,
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarQueryState,
} from "../model/calendarQueryMachine";

const APP_CALENDAR_DOCUMENT_KINDS: ReadonlyArray<string> =
  APP_DOCUMENT_PROJECTOR_DEFINITIONS.filter(
    (definition) => definition.extractCalendarItems !== undefined,
  ).map((definition) => definition.kind);

interface CalendarDataQueryParams {
  readonly categories: ReadonlyArray<DocumentCalendarCategory>;
  readonly containersReady: boolean;
  readonly currentOrganizationId: string | null;
  readonly domainScope: unknown;
  readonly jumpId?: number | undefined;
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
  readonly errorAtJumpIdRef: MutableRefObject<number>;
  readonly isCancelled: () => boolean;
  readonly jumpId: number;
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
    errorAtJumpIdRef,
    isCancelled,
    jumpId,
    logError,
    rangeEnd,
    rangeStart,
    requestId,
    tearleads,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  } = input;
  const shared = {
    currentOrganizationId,
    documentKinds: APP_CALENDAR_DOCUMENT_KINDS,
    scope: {
      excludedContainerIds: trashContainerIds,
      kind: "global" as const,
    },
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
      errorAtJumpIdRef.current = jumpId;
      dispatchQuery({
        message: unknownErrorMessage(error),
        range: requestedRange,
        requestId,
        type: "fail",
      });
    });
}

/**
 * Queries visible calendar sources and items for the active range, discarding
 * stale completions via request ids and cancelling cleanly on unmount or
 * superseded requests.
 */
export function useCalendarDataQuery(params: CalendarDataQueryParams) {
  const {
    categories,
    containersReady,
    currentOrganizationId,
    domainScope,
    jumpId = 0,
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
  const jumpIdRef = useRef(jumpId);
  jumpIdRef.current = jumpId;
  const errorAtJumpIdRef = useRef(0);
  const retryToken =
    queryState.status === "error" && jumpId !== errorAtJumpIdRef.current
      ? jumpId
      : 0;

  useEffect(() => {
    // Re-run whenever persisted document projections or post-error jumps advance.
    void refreshRevision;
    void retryToken;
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
      errorAtJumpIdRef,
      isCancelled: () => cancelled,
      jumpId: jumpIdRef.current,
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
    rangeEnd,
    rangeStart,
    refreshRevision,
    retryToken,
    tearleads,
    trashContainerIds,
    visibleForeignSystemContainerNames,
    visibleSystemSlotList,
  ]);

  return queryState;
}
