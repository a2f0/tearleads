import {
  type DocumentCalendarCategory,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import { useEffect, useReducer, useRef } from "react";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "../../../document-types/projectors";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import {
  INITIAL_CALENDAR_QUERY_STATE,
  transitionCalendarQueryState,
} from "../model/calendarQueryMachine";

const APP_CALENDAR_DOCUMENT_KINDS: ReadonlyArray<string> =
  APP_DOCUMENT_PROJECTOR_DEFINITIONS.filter(
    (definition) => definition.extractCalendarItems !== undefined,
  ).map((definition) => definition.kind);

/**
 * Queries visible calendar sources and items for the active range, discarding
 * stale completions via request ids and cancelling cleanly on unmount or
 * superseded requests.
 */
export function useCalendarDataQuery(params: {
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
    let cancelled = false;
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
        if (cancelled) return;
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
        if (cancelled || isDatabaseUnavailableError(error)) return;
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

    return () => {
      cancelled = true;
    };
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
