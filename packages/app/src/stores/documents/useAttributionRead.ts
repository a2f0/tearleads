import { useEffect, useMemo, useReducer } from "react";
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
  followAttributionRead,
  heldAttributionResult,
  transitionAttributionRead,
} from "./attributionReadMachine";
import { completeVersionOf, type ServerCopy } from "./serverCopy";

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
    Boolean(input.documentId) &&
    input.isAuthenticated &&
    input.online &&
    input.dbReady
  );
}

/**
 * The document and session that a read belongs to, or null when there is
 * nothing to fetch. A new object only with another document or session.
 */
function useAttributionScope(documentId: string | null, enabled: boolean) {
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

  const canFetch = shouldFetchAttribution({
    dbReady,
    documentId,
    enabled,
    isAuthenticated,
    online,
  });

  return useMemo(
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
}

/** Whose signatures a reader asks for, and whether it needs them now. */
export interface AttributionReadInput {
  readonly enabled: boolean;
  readonly serverCopy: ServerCopy;
}

/** What a read is told when it starts. */
export interface AttributionReadContext<Result> {
  /** Whether its request is still the current one, so a long read can stop. */
  readonly isCurrent: () => boolean;
  /** The latest result read in its scope, which it refreshes; or null. */
  readonly previous: Result | null;
}

/**
 * Reads what a reader of `serverCopy` needs, once for each version of the
 * complete copy: see `followAttributionRead`. `load` resolves null for a read
 * that yielded nothing usable and rejects for one that failed but leaves what
 * was read before standing. Its result is dropped if its request is no longer
 * the current one. Readers project the state with `currentAttributionResult`
 * or `heldAttributionResult`.
 */
export function useAttributionRead<Result>(
  { enabled, serverCopy }: AttributionReadInput,
  load: (
    request: AttributionReadRequest,
    context: AttributionReadContext<Result>,
  ) => Promise<Result | null>,
): {
  readonly request: AttributionReadRequest | null;
  readonly state: AttributionReadState<Result>;
} {
  const [state, dispatch] = useReducer(
    (
      current: AttributionReadState<Result>,
      event: AttributionReadEvent<Result>,
    ) => transitionAttributionRead<Result>(current, event),
    { status: "idle" },
  );
  // Followed while rendering, so that no frame shows what was read for another
  // version as if it were the answer for this one.
  const request = followAttributionRead(
    state,
    useAttributionScope(
      serverCopy.status === "none" ? null : serverCopy.documentId,
      enabled,
    ),
    completeVersionOf(serverCopy),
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
            ? { type: "failed", keepsPrevious: false, request }
            : { type: "loaded", request, result },
        );
      },
      () => {
        if (active) dispatch({ type: "failed", keepsPrevious: true, request });
      },
    );
    return () => {
      active = false;
    };
  }, [load, loading, request]);
  return { request, state };
}
