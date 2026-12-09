import type { DocumentSummary } from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import {
  type DocumentSummaryLoadEvent,
  type DocumentSummaryLoadState,
  initialDocumentSummaryLoad,
  transitionDocumentSummaryLoad,
} from "../../../../stores/explorer/documentSummaryLoadMachine";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";

interface RetainedDocumentSummaryState {
  readonly load: DocumentSummaryLoadState;
  readonly retained: DocumentSummary | null;
}

function initialRetainedDocumentSummary(
  known: DocumentSummary | null,
): RetainedDocumentSummaryState {
  return {
    load: initialDocumentSummaryLoad(known),
    retained: known,
  };
}

type RetainedDocumentSummaryEvent =
  | Exclude<DocumentSummaryLoadEvent, { readonly type: "load-started" }>
  | {
      readonly localId: string;
      readonly request: number;
      readonly type: "load-started";
    };

// Keep the last loaded summary visible while the same localId reloads (for
// example when accessible organizations update during background sync), while
// still dropping it fail-closed if the reload settles missing or failed or if
// navigation moves to a different document.
function transitionRetainedDocumentSummary(
  state: RetainedDocumentSummaryState,
  event: RetainedDocumentSummaryEvent,
): RetainedDocumentSummaryState {
  const nextLoad = transitionDocumentSummaryLoad(state.load, event);
  let retained: DocumentSummary | null = null;
  if (nextLoad.status === "loaded") {
    retained = nextLoad.documentSummary;
  } else if (nextLoad.status === "loading") {
    retained =
      event.type === "load-started" && state.retained?.id !== event.localId
        ? null
        : state.retained;
  }

  if (nextLoad === state.load && retained === state.retained) {
    return state;
  }
  return { load: nextLoad, retained };
}

/**
 * The summary of a document a route names by local id: the caller's fallback
 * when it already holds that document, otherwise loaded. `retry` asks the
 * loader again, for a document that may have hydrated since it answered with
 * none.
 */
export function useExplorerDocumentSummary(params: {
  fallbackDocumentSummary: DocumentSummary | null;
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  localId: string;
}) {
  const { fallbackDocumentSummary, loadDocumentSummary, localId } = params;
  const known =
    fallbackDocumentSummary?.id === localId ? fallbackDocumentSummary : null;
  const [state, send] = useReducer(
    transitionRetainedDocumentSummary,
    known,
    initialRetainedDocumentSummary,
  );
  const latestRequest = useRef(0);

  const load = useCallback(() => {
    if (known !== null) {
      send({ documentSummary: known, type: "known" });
      return;
    }
    latestRequest.current += 1;
    const request = latestRequest.current;
    send({ localId, request, type: "load-started" });
    loadDocumentSummary(localId).then(
      (documentSummary) =>
        send({ documentSummary, request, type: "load-finished" }),
      (error: unknown) =>
        send({
          message: unknownErrorMessage(error),
          request,
          type: "load-failed",
        }),
    );
  }, [known, loadDocumentSummary, localId]);

  useEffect(() => {
    load();
  }, [load]);

  const { load: loadState, retained } = state;
  const retainedForRoute = retained?.id === localId ? retained : null;
  // Effects run after the render that changes `localId`: never hand that
  // render the previous document's summary.
  let documentSummary: DocumentSummary | null = null;
  if (
    loadState.status === "loaded" &&
    loadState.documentSummary.id === localId
  ) {
    documentSummary = loadState.documentSummary;
  } else if (loadState.status === "loading") {
    documentSummary = retainedForRoute;
  }

  return {
    documentSummary,
    documentSummaryError:
      loadState.status === "failed" ? loadState.message : null,
    isLoadingDocumentSummary:
      loadState.status === "loading" && retainedForRoute === null,
    retry: load,
  };
}
