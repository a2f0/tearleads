import { isDocumentsAuthorityCurrent } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { findEngineDocumentOwner } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useDocumentsAuthorityGeneration } from "../../../stores/documents/useDocumentsAuthorityGeneration";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { createBoundedRetrySchedule } from "../hooks/boundedRetry";
import {
  type ProfileDocumentDiscoveryEvent,
  type ProfileDocumentDiscoveryState,
  transitionProfileDocumentDiscovery,
} from "./profileDocumentDiscoveryMachine";
import {
  type ProfileDocumentRequestEvent,
  type ProfileDocumentRequestState,
  transitionProfileDocumentRequest,
} from "./profileDocumentRequestMachine";

interface ProfileDocumentBinding {
  readonly containerId: string;
  readonly documentId: string;
  readonly localId: string;
}

type Actions = ReturnType<typeof useOrgManagerActions>;

interface ProfileDocumentBindingInput {
  documentId: string | null;
  ensureContainer: Actions["ensureRosterProfileContainer"];
  ensureDocument?: Actions["ensureOrganizationProfileDocument"] | undefined;
  organizationId: string;
  preferredLocalId: string;
  retryContainer?: boolean | undefined;
  subscribeToContainers?: Actions["subscribeToContainers"] | undefined;
}

type ProfileBindingResolution =
  | { status: "ready"; value: ProfileDocumentBinding }
  // No local row holds the target remote id yet; discovery may persist one.
  | { status: "missing"; containerId: string; documentId: string }
  | { status: "unavailable" | "retry" };

async function resolveEngineProfileBinding(
  request: ProfileDocumentBindingInput,
  engineClient: EngineClient,
  stillCurrent: () => boolean,
): Promise<ProfileBindingResolution> {
  if (!request.documentId && !request.ensureDocument) {
    return { status: "unavailable" };
  }
  const container = await request.ensureContainer();
  if (!stillCurrent()) return { status: "unavailable" };
  if (!container?.id) return { status: "retry" };
  const targetDocumentId =
    request.documentId ?? (await request.ensureDocument?.(null)) ?? null;
  if (!stillCurrent() || !targetDocumentId) return { status: "unavailable" };
  const owner = await findEngineDocumentOwner(engineClient, {
    documentId: targetDocumentId,
    preferredLocalId: request.preferredLocalId,
  });
  if (!stillCurrent()) return { status: "unavailable" };
  if (owner) {
    return {
      status: "ready",
      value: {
        containerId: container.id,
        documentId: targetDocumentId,
        localId: owner.id,
      },
    };
  }
  return {
    status: "missing",
    containerId: container.id,
    documentId: targetDocumentId,
  };
}

async function resolveBinding(
  request: ProfileDocumentBindingInput,
  engineClient: EngineClient | null,
  stillCurrent: () => boolean,
): Promise<ProfileBindingResolution> {
  if (!engineClient) {
    return { status: "unavailable" };
  }
  return resolveEngineProfileBinding(request, engineClient, stillCurrent);
}

interface ProfileBindingRequest extends ProfileDocumentBindingInput {
  readonly authority: number;
  readonly engineClient: EngineClient | null;
  readonly tearleads: Tearleads;
}

function transitionEngineInvalidation(
  state: ProfileDocumentDiscoveryState,
): ProfileDocumentDiscoveryState {
  if (state.status === "resolving") {
    return { ...state, notified: true };
  }
  if (state.status === "awaiting") {
    return { status: "rediscovered" };
  }
  return state;
}

function subscribeProfileBindingDiscovery(
  request: ProfileBindingRequest,
  onEngineInvalidation: () => void,
  onContainerChange: () => void,
  observe: (event: ProfileDocumentDiscoveryEvent) => void,
): () => void {
  const unsubscribeContainers =
    request.subscribeToContainers?.(onContainerChange);
  let unsubscribeDiscovery: () => void;
  if (request.engineClient) {
    const unsubExplorer = request.engineClient.subscribe(
      "explorer",
      onEngineInvalidation,
    );
    const unsubContacts = request.engineClient.subscribe(
      "contacts",
      onEngineInvalidation,
    );
    unsubscribeDiscovery = () => {
      unsubExplorer();
      unsubContacts();
    };
  } else {
    unsubscribeDiscovery = request.tearleads.documents.subscribe(
      (document, { placementChanged }) =>
        observe({ type: "persisted", document, placementChanged }),
    );
  }
  return () => {
    unsubscribeDiscovery();
    unsubscribeContainers?.();
  };
}

function triggerEngineSyncNow(engineClient: EngineClient): void {
  void engineClient.dispatch({ method: "syncNow" }).catch(() => undefined);
}

function settleProfileBindingResult(
  result: ProfileBindingResolution,
  ctx: {
    readonly dispatch: (
      event: ProfileDocumentRequestEvent<ProfileDocumentBinding>,
    ) => void;
    readonly getDiscoveryStatus: () => ProfileDocumentDiscoveryState["status"];
    readonly nudgeSyncOnce: () => void;
    readonly observe: (event: ProfileDocumentDiscoveryEvent) => void;
    readonly request: ProfileBindingRequest;
    readonly retry: ReturnType<typeof createBoundedRetrySchedule>;
    readonly setAwaitingContainer: () => void;
    readonly unavailable: () => void;
  },
): void {
  if (result.status === "missing") {
    ctx.observe({
      type: "missing",
      containerId: result.containerId,
      documentId: result.documentId,
    });
    if (ctx.getDiscoveryStatus() !== "awaiting") return;
    ctx.nudgeSyncOnce();
    ctx.unavailable();
    return;
  }
  ctx.observe({ type: "settled" });
  if (result.status === "ready") {
    ctx.dispatch({
      type: "resolved",
      request: ctx.request,
      value: result.value,
    });
    return;
  }
  if (result.status === "retry" && ctx.request.retryContainer) {
    ctx.setAwaitingContainer();
    if (!ctx.retry.exhausted) ctx.retry.scheduleNext();
    else ctx.unavailable();
    return;
  }
  ctx.unavailable();
}

/** Resolves one request until the returned cleanup runs. A target that is
 * not yet local is retried on discovery; resolution never creates one. */
function startBindingResolution(
  request: ProfileBindingRequest,
  isCommitted: () => boolean,
  dispatch: (
    event: ProfileDocumentRequestEvent<ProfileDocumentBinding>,
  ) => void,
): () => void {
  let active = true;
  const stillCurrent = () =>
    active &&
    isCommitted() &&
    isDocumentsAuthorityCurrent(request.tearleads, request.authority);
  const unavailable = () => {
    if (stillCurrent()) dispatch({ type: "unavailable", request });
  };
  const retry = createBoundedRetrySchedule(attempt);
  let discovery: ProfileDocumentDiscoveryState = { status: "idle" };
  let awaitingContainer = false;
  let nudgedSync = false;
  const restart = () => {
    dispatch({ type: "started", request });
    attempt();
  };
  const observe = (event: ProfileDocumentDiscoveryEvent) => {
    discovery = transitionProfileDocumentDiscovery(discovery, event);
    if (discovery.status === "rediscovered" && stillCurrent()) restart();
  };
  const retryOnContainerListed = () => {
    if (!stillCurrent() || !awaitingContainer) return;
    awaitingContainer = false;
    retry.cancel();
    restart();
  };
  const handleEngineInvalidation = () => {
    if (!stillCurrent()) return;
    if (awaitingContainer) {
      retryOnContainerListed();
      return;
    }
    const prevStatus = discovery.status;
    const next = transitionEngineInvalidation(discovery);
    discovery = next;
    if (prevStatus === "awaiting" && next.status === "rediscovered") {
      restart();
    }
  };
  const unsubscribe = subscribeProfileBindingDiscovery(
    request,
    handleEngineInvalidation,
    retryOnContainerListed,
    observe,
  );
  const nudgeSyncOnce = () => {
    if (request.engineClient && !nudgedSync) {
      nudgedSync = true;
      triggerEngineSyncNow(request.engineClient);
    }
  };
  async function resolve() {
    awaitingContainer = false;
    observe({ type: "resolving", documentId: request.documentId });
    const result = await resolveBinding(
      request,
      request.engineClient,
      stillCurrent,
    );
    if (stillCurrent()) {
      settleProfileBindingResult(result, {
        dispatch,
        getDiscoveryStatus: () => discovery.status,
        nudgeSyncOnce,
        observe,
        request,
        retry,
        setAwaitingContainer: () => {
          awaitingContainer = true;
        },
        unavailable,
      });
    }
  }
  function attempt() {
    void resolve().catch(() => {
      observe({ type: "settled" });
      unavailable();
    });
  }
  restart();
  return () => {
    active = false;
    retry.cancel();
    unsubscribe();
  };
}

export function useProfileDocumentBinding({
  documentId,
  ensureContainer,
  ensureDocument,
  organizationId,
  preferredLocalId,
  retryContainer = false,
  subscribeToContainers,
}: ProfileDocumentBindingInput): ProfileDocumentRequestState<ProfileDocumentBinding> {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const authority = useDocumentsAuthorityGeneration();
  // Object identity distinguishes A -> B -> A, even when the final values
  // equal the first request. Only a documents authority change, not every
  // runtime notification, invalidates the bind.
  const request = useMemo(
    () => ({
      authority,
      documentId,
      engineClient,
      ensureContainer,
      ensureDocument,
      organizationId,
      preferredLocalId,
      retryContainer,
      subscribeToContainers,
      tearleads,
    }),
    [
      authority,
      documentId,
      engineClient,
      ensureContainer,
      ensureDocument,
      organizationId,
      preferredLocalId,
      retryContainer,
      subscribeToContainers,
      tearleads,
    ],
  );
  const committedRequest = useRef<object | null>(request);
  const [state, dispatch] = useReducer(
    transitionProfileDocumentRequest<ProfileDocumentBinding>,
    { status: "loading", request },
  );

  useLayoutEffect(() => {
    committedRequest.current = request;
    return () => {
      if (committedRequest.current === request) committedRequest.current = null;
    };
  }, [request]);

  useEffect(
    () =>
      startBindingResolution(
        request,
        () => committedRequest.current === request,
        dispatch,
      ),
    [request],
  );

  // Mask old content during render, before effect cleanup/reset can run.
  return state.request === request ? state : { status: "loading", request };
}
