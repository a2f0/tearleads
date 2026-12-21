import type { EngineDeviceEnrollmentSummary } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import {
  buildRootKeysFromIdentity,
  ensureAuthenticatedEngineSyncSession,
} from "./engineAuthSessionHelpers";
import {
  clearDeferredEnrollmentNeeded,
  type DeferredEnrollmentTarget,
  readDeferredEnrollmentNeeded,
  subscribeDeferredEnrollmentNeeded,
} from "./engineEnrollmentRetryBus";
import {
  DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS,
  type EngineEnrollmentRetryEvent,
  type EngineEnrollmentRetryState,
  INITIAL_ENGINE_ENROLLMENT_RETRY_STATE,
  isRetryableEnrollmentError,
  transitionEngineEnrollmentRetry,
} from "./engineEnrollmentRetryMachine";

export interface DeferredEnrollmentRetryOptions {
  readonly apiBaseUrl: string;
  readonly delaysMs?: readonly number[] | undefined;
  readonly onEnrolled?: (() => void) | undefined;
}

type EnrollmentRetryOutcome =
  | "enrolled"
  | "refused"
  | "removed"
  | "superseded"
  | "unavailable";

function targetScopeKey(target: DeferredEnrollmentTarget): string {
  return JSON.stringify([
    target.apiOrigin,
    target.signingFingerprint,
    target.userId,
  ]);
}

function matchesLiveSession(
  target: DeferredEnrollmentTarget,
  apiOrigin: string,
  tearleads: Tearleads,
): boolean {
  const { session, identity } = tearleads;
  return (
    target.apiOrigin === apiOrigin &&
    session.isAuthenticated &&
    session.userId === target.userId &&
    Boolean(session.authToken) &&
    identity.signingFingerprint === target.signingFingerprint &&
    buildRootKeysFromIdentity(identity) !== null
  );
}

function enrollmentMatchesTarget(
  enrollment: EngineDeviceEnrollmentSummary,
  target: DeferredEnrollmentTarget,
): boolean {
  if (enrollment.status !== "enrolled") return false;
  if (!target.serverHeadHash) return true;
  if (enrollment.chainStateHash !== target.serverHeadHash) return false;
  return (
    target.serverHeadVersion === null ||
    enrollment.chainVersion === target.serverHeadVersion
  );
}

function checkStoredEnrollment(
  enrollment: EngineDeviceEnrollmentSummary | null,
  client: EngineClient,
  target: DeferredEnrollmentTarget,
  onEnrolled: (() => void) | undefined,
): "enrolled" | "removed" | null {
  if (!enrollment) return null;
  if (enrollment.status === "removed") {
    clearDeferredEnrollmentNeeded(client, target.userId);
    return "removed";
  }
  if (enrollmentMatchesTarget(enrollment, target)) {
    clearDeferredEnrollmentNeeded(client, target.userId);
    onEnrolled?.();
    return "enrolled";
  }
  return null;
}

async function runSingleEnrollmentRetry(input: {
  readonly apiBaseUrl: string;
  readonly apiOrigin: string;
  readonly client: EngineClient;
  readonly onEnrolled: (() => void) | undefined;
  readonly signal: AbortSignal;
  readonly target: DeferredEnrollmentTarget;
  readonly tearleads: Tearleads;
}): Promise<EnrollmentRetryOutcome> {
  const { apiBaseUrl, apiOrigin, client, onEnrolled, signal, target } = input;
  const { tearleads } = input;
  const isCurrent = () =>
    !signal.aborted && matchesLiveSession(target, apiOrigin, tearleads);
  const rootKeys = buildRootKeysFromIdentity(tearleads.identity);
  if (!isCurrent() || !rootKeys) return "superseded";
  try {
    const existing = await client.dispatch({
      identityTrustDomain: apiOrigin,
      method: "getDeviceEnrollment",
      userId: target.userId,
    });
    if (!isCurrent()) return "superseded";
    if (existing.kind === "deviceEnrollment") {
      const settled = checkStoredEnrollment(
        existing.enrollment,
        client,
        target,
        onEnrolled,
      );
      if (settled) return settled;
    }
    await ensureAuthenticatedEngineSyncSession(
      client,
      apiBaseUrl,
      tearleads,
      signal,
    );
    if (!isCurrent()) return "superseded";
    const data = await runEngineRemoteAuthWorkflow(
      client,
      { operation: "enrollDevice", rootKeys, userId: target.userId },
      { signal },
    );
    if (!isCurrent()) return "superseded";
    clearDeferredEnrollmentNeeded(client, target.userId);
    if (readNonEmptyString(readRecordField(data, "outcome")) === "removed") {
      return "removed";
    }
    onEnrolled?.();
    return "enrolled";
  } catch (error: unknown) {
    if (!isCurrent()) return "superseded";
    if (isRetryableEnrollmentError(error)) {
      tearleads.logError("Deferred device enrollment retry failed", error);
      return "unavailable";
    }
    clearDeferredEnrollmentNeeded(client, target.userId);
    tearleads.logError(
      "Deferred device enrollment refused; stopping retries",
      error,
    );
    return "refused";
  }
}

interface RetryDriverContext {
  readonly apiBaseUrl: string;
  readonly apiOrigin: string;
  readonly client: EngineClient;
  readonly delays: readonly number[];
  readonly onEnrolled: (() => void) | undefined;
  readonly tearleads: Tearleads;
}

function createEnrollmentRetryDriver(ctx: RetryDriverContext) {
  let state: EngineEnrollmentRetryState = INITIAL_ENGINE_ENROLLMENT_RETRY_STATE;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeTarget: DeferredEnrollmentTarget | null = null;
  let attemptAbort: AbortController | null = null;
  let nextRequestId = 1;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const abortAttempt = () => {
    attemptAbort?.abort();
    attemptAbort = null;
  };
  const startAttempt = (
    target: DeferredEnrollmentTarget,
    requestId: number,
  ) => {
    abortAttempt();
    const controller = new AbortController();
    attemptAbort = controller;
    void runSingleEnrollmentRetry({
      ...ctx,
      signal: controller.signal,
      target,
    }).then((outcome) => {
      if (attemptAbort === controller) attemptAbort = null;
      apply(
        {
          maxAttempts: ctx.delays.length,
          nextRequestId: nextRequestId++,
          online: ctx.tearleads.network.online,
          requestId,
          retryAgain: outcome === "unavailable",
          type: "retry_settled",
        },
        target,
      );
    });
  };
  const runNextEffect = (
    previous: EngineEnrollmentRetryState,
    next: EngineEnrollmentRetryState,
    current: DeferredEnrollmentTarget,
  ) => {
    if (next.status === "waiting") {
      const delayMs = ctx.delays[next.attempt - 1];
      if (delayMs === undefined) return;
      timer = setTimeout(() => {
        timer = null;
        apply({ requestId: next.requestId, type: "timer_fired" }, current);
      }, delayMs);
      return;
    }
    if (next.status !== "retrying") return;
    if (previous.status === "retrying" && previous.requestId === next.requestId)
      return;
    startAttempt(current, next.requestId);
  };
  const apply = (
    event: EngineEnrollmentRetryEvent,
    target?: DeferredEnrollmentTarget | null,
  ) => {
    const previous = state;
    const next = transitionEngineEnrollmentRetry(previous, event);
    if (next === previous) return;
    state = next;
    cancelTimer();
    if (next.status !== "retrying") abortAttempt();
    if (next.status === "idle" || next.status === "disposed") {
      activeTarget = null;
      return;
    }
    if (target) activeTarget = target;
    if (activeTarget) runNextEffect(previous, next, activeTarget);
  };
  return {
    apply,
    isIdle: () => state.status === "idle",
    nextId: () => nextRequestId++,
  };
}

/**
 * Retries a transiently failed root-key device enrollment in the same session,
 * with bounded backoff delays (`[5s, 15s, 30s]`) and immediate retries when
 * connectivity returns. Never retries removed devices or permanent refusals,
 * and sends nothing after a healthy sign-in.
 */
export function bindEngineDeferredEnrollmentRetry(
  client: EngineClient,
  tearleads: Tearleads,
  options: DeferredEnrollmentRetryOptions,
): () => void {
  const apiOrigin = resolveCanonicalApiOrigin(options.apiBaseUrl);
  if (!apiOrigin) return () => {};
  const delays =
    options.delaysMs ?? DEFAULT_DEFERRED_ENROLLMENT_RETRY_DELAYS_MS;
  const driver = createEnrollmentRetryDriver({
    apiBaseUrl: options.apiBaseUrl,
    apiOrigin,
    client,
    delays,
    onEnrolled: options.onEnrolled,
    tearleads,
  });
  let wasAuthenticated = tearleads.session.isAuthenticated;
  let wasOnline = tearleads.network.online;

  const reconcile = (target: DeferredEnrollmentTarget | null) => {
    if (!target || !matchesLiveSession(target, apiOrigin, tearleads)) {
      if (!driver.isIdle()) driver.apply({ type: "reset" });
      return;
    }
    driver.apply(
      {
        maxAttempts: delays.length,
        nextRequestId: driver.nextId(),
        online: tearleads.network.online,
        scopeKey: targetScopeKey(target),
        type: "schedule",
      },
      target,
    );
  };

  const onSessionOrIdentityChange = () => {
    const isAuthenticated = tearleads.session.isAuthenticated;
    const pending = readDeferredEnrollmentNeeded(client);
    if (wasAuthenticated && !isAuthenticated) {
      clearDeferredEnrollmentNeeded(client);
    } else if (
      pending &&
      isAuthenticated &&
      tearleads.session.userId !== pending.userId
    ) {
      clearDeferredEnrollmentNeeded(client, pending.userId);
    }
    wasAuthenticated = isAuthenticated;
    reconcile(readDeferredEnrollmentNeeded(client));
  };

  const onNetworkChange = (online: boolean) => {
    const previouslyOnline = wasOnline;
    wasOnline = online;
    if (!online) {
      driver.apply({ type: "network_offline" });
      return;
    }
    if (previouslyOnline) return;
    const pending = readDeferredEnrollmentNeeded(client);
    if (pending && matchesLiveSession(pending, apiOrigin, tearleads)) {
      driver.apply(
        {
          maxAttempts: delays.length,
          nextRequestId: driver.nextId(),
          scopeKey: targetScopeKey(pending),
          type: "network_online",
        },
        pending,
      );
    }
  };

  const unsubscribes = [
    subscribeDeferredEnrollmentNeeded(client, (target) => reconcile(target)),
    tearleads.session.subscribe(onSessionOrIdentityChange),
    tearleads.identity.subscribe(onSessionOrIdentityChange),
    tearleads.network.subscribe(onNetworkChange),
    client.onEngineRestart?.(() =>
      reconcile(readDeferredEnrollmentNeeded(client)),
    ),
  ];

  reconcile(readDeferredEnrollmentNeeded(client));

  return () => {
    driver.apply({ type: "dispose" });
    for (const unsubscribe of unsubscribes) unsubscribe?.();
  };
}
