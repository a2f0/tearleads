import { useEffect, useMemo, useReducer, useState } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../../providers/engine/resolveReadyEngineClientForIdentity";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  type AttributionReadEvent,
  type AttributionReadRequest,
  type AttributionReadState,
  heldAttributionResult,
  transitionAttributionRead,
} from "./attributionReadMachine";

// Attribution is a synced-remote, authenticated, online concern that also
// depends on the local engine/DB being ready to supply final void verdicts so
// reads never fail closed into a permanent "unavailable" state while opening.
export function shouldFetchAttribution(input: {
  dbReady: boolean;
  documentId: string | null;
  enabled: boolean;
  isAuthenticated: boolean;
  online: boolean;
}): boolean {
  return (
    input.enabled &&
    input.documentId !== null &&
    input.isAuthenticated &&
    input.online &&
    input.dbReady
  );
}

/**
 * The request for one attribution read: a new object whenever the document,
 * the session, or a completed sync should start another, and null when there
 * is nothing to fetch. Its `scope` changes only with the document or the
 * session. Readers key their read on the request's identity.
 */
export function useAttributionRequest({
  documentId,
  syncing,
  enabled,
}: {
  documentId: string | null;
  syncing: boolean;
  enabled: boolean;
}): AttributionReadRequest | null {
  const { containerContents } = useTearleads();
  const runtime = useTearleadsRuntime();
  const engineHost = useOptionalEngineHost();
  const { isAuthenticated, organizationId, userId, authToken } = runtime.auth;
  const { signingFingerprint } = runtime.crypto;
  const { dbId, dbStatus } = runtime.infra;
  const { online, domainScope } = runtime.state;
  const engineClient = engineHost
    ? resolveReadyEngineClientForIdentity(
        {
          engineState: engineHost.state,
          lifecycle: engineHost.lifecycleSnapshot,
        },
        signingFingerprint,
      )
    : null;
  const dbReady =
    dbStatus === "ready" && (engineHost === null || engineClient !== null);

  // Re-fetch after each sync cycle completes: a sync can pull in rows written by
  // peers the current segment set does not yet cover, whose server attribution
  // is now available. This runs while rendering, so that no frame shows what
  // was read before the sync as if it were the answer for the state after it.
  const [sync, setSync] = useState({ completions: 0, syncing });
  if (sync.syncing !== syncing) {
    setSync({
      completions: sync.completions + (syncing ? 0 : 1),
      syncing,
    });
  }
  const syncCompletions = sync.completions;

  const canFetch = shouldFetchAttribution({
    dbReady,
    documentId,
    enabled,
    isAuthenticated,
    online,
  });

  const scope = useMemo(
    () =>
      canFetch && documentId !== null
        ? {
            documentId,
            containerContents,
            dbId,
            engineClient,
            organizationId,
            userId,
            authToken,
            signingFingerprint,
            domainScope,
          }
        : null,
    [
      canFetch,
      containerContents,
      dbId,
      engineClient,
      documentId,
      organizationId,
      userId,
      authToken,
      signingFingerprint,
      domainScope,
    ],
  );
  return useMemo(
    () =>
      scope === null
        ? null
        : { documentId: scope.documentId, scope, syncCompletions },
    [scope, syncCompletions],
  );
}

/** What a read is told when it starts. */
export interface AttributionReadContext<Result> {
  /** Whether its request is still the current one, so a long read can stop. */
  readonly isCurrent: () => boolean;
  /** The latest result read in its scope, which it refreshes; or null. */
  readonly previous: Result | null;
}

/**
 * Run one attribution read per request, through `transitionAttributionRead`.
 * `load` resolves null for a read that yielded nothing usable, and its result
 * is dropped if its request is no longer the current one. Readers project the
 * state with `currentAttributionResult` or `heldAttributionResult`.
 */
export function useAttributionRead<Result>(
  request: AttributionReadRequest | null,
  load: (
    request: AttributionReadRequest,
    context: AttributionReadContext<Result>,
  ) => Promise<Result | null>,
): AttributionReadState<Result> {
  const [state, dispatch] = useReducer(
    (
      current: AttributionReadState<Result>,
      event: AttributionReadEvent<Result>,
    ) => transitionAttributionRead<Result>(current, event),
    { status: "idle" },
  );
  useEffect(() => dispatch({ type: "request", request }), [request]);
  const loading = state.status === "loading" ? state : null;
  useEffect(() => {
    if (!loading || loading.request !== request) return;
    let active = true;
    void load(request, {
      isCurrent: () => active,
      previous: heldAttributionResult(loading, loading.request),
    }).then(
      (result) => {
        if (!active) return;
        dispatch(
          result === null
            ? { type: "failed", request }
            : { type: "loaded", request, result },
        );
      },
      () => {
        if (active) dispatch({ type: "failed", request });
      },
    );
    return () => {
      active = false;
    };
  }, [load, loading, request]);
  return state;
}
