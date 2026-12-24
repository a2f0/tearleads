import type { EngineClient } from "../../engine";

/** Identifies a root-key sign-in whose initial device enrollment failed transiently. */
export interface DeferredEnrollmentTarget {
  readonly apiOrigin: string;
  readonly serverHeadHash: string | null;
  readonly serverHeadVersion: number | null;
  readonly signingFingerprint: string;
  readonly userId: string;
}

/**
 * How an enrollment after a sign-in ended. `confirmed` is one that had been
 * stored without an answer, `unchanged` needed no request or could not be sent, and
 * `left` did not end well because the user had left the sign-in.
 */
export type RootLoginEnrollmentOutcome =
  | "confirmed"
  | "enrolled"
  | "left"
  | "removed"
  | "unchanged";

type DeferredEnrollmentListener = (
  target: DeferredEnrollmentTarget | null,
) => void;

interface ClientEnrollmentState {
  enrollmentChain: Promise<void>;
  inFlightRootLogin: Promise<RootLoginEnrollmentOutcome> | null;
  readonly listeners: Set<DeferredEnrollmentListener>;
  pendingTarget: DeferredEnrollmentTarget | null;
}

const stateByClient = new WeakMap<EngineClient, ClientEnrollmentState>();

function getOrCreateClientEnrollmentState(
  client: EngineClient,
): ClientEnrollmentState {
  const existing = stateByClient.get(client);
  if (existing) return existing;
  const created: ClientEnrollmentState = {
    enrollmentChain: Promise.resolve(),
    inFlightRootLogin: null,
    listeners: new Set(),
    pendingTarget: null,
  };
  stateByClient.set(client, created);
  return created;
}

function notify(
  state: ClientEnrollmentState,
  target: DeferredEnrollmentTarget | null,
): void {
  for (const listener of state.listeners) {
    listener(target);
  }
}

/**
 * Serializes `enrollDevice` attempts on one `EngineClient` so a post-login or
 * post-renewal enrollment never races a timed deferred retry.
 */
export function runSerializedClientEnrollment<T>(
  client: EngineClient,
  work: () => Promise<T>,
): Promise<T> {
  const state = getOrCreateClientEnrollmentState(client);
  const next = state.enrollmentChain.then(work, work);
  state.enrollmentChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Deduplicates overlapping root-key login enrollments on one `EngineClient`
 * while still serializing them against any in-flight deferred retry.
 */
export function runDeduplicatedRootLoginEnrollment(
  client: EngineClient,
  work: () => Promise<RootLoginEnrollmentOutcome>,
): Promise<RootLoginEnrollmentOutcome> {
  const state = getOrCreateClientEnrollmentState(client);
  if (state.inFlightRootLogin) return state.inFlightRootLogin;
  const run = runSerializedClientEnrollment(client, work).finally(() => {
    if (state.inFlightRootLogin === run) {
      state.inFlightRootLogin = null;
    }
  });
  state.inFlightRootLogin = run;
  return run;
}

/** Whether a persisted enrolled row already matches the login response's head. */
export function isEnrollmentCurrentForHead(
  enrollment: {
    readonly chainStateHash: string;
    readonly chainVersion: number;
  },
  serverHeadHash: string | null,
  serverHeadVersion: number | null,
): boolean {
  if (!serverHeadHash) return true;
  if (enrollment.chainStateHash !== serverHeadHash) return false;
  return (
    serverHeadVersion === null || enrollment.chainVersion === serverHeadVersion
  );
}

/** Records a transiently failed enrollment so a bound follower can retry it. */
export function reportDeferredEnrollmentNeeded(
  client: EngineClient,
  target: DeferredEnrollmentTarget,
): void {
  const state = getOrCreateClientEnrollmentState(client);
  state.pendingTarget = target;
  notify(state, target);
}

/** Clears a pending deferred enrollment once enrolled, removed, or permanently refused. */
export function clearDeferredEnrollmentNeeded(
  client: EngineClient,
  userId?: string | undefined,
): void {
  const state = stateByClient.get(client);
  if (!state?.pendingTarget) return;
  if (userId !== undefined && state.pendingTarget.userId !== userId) return;
  state.pendingTarget = null;
  notify(state, null);
}

/** Reads any pending deferred enrollment target recorded for `client`. */
export function readDeferredEnrollmentNeeded(
  client: EngineClient,
): DeferredEnrollmentTarget | null {
  return stateByClient.get(client)?.pendingTarget ?? null;
}

/** Subscribes to deferred-enrollment updates on `client`. */
export function subscribeDeferredEnrollmentNeeded(
  client: EngineClient,
  listener: DeferredEnrollmentListener,
): () => void {
  const state = getOrCreateClientEnrollmentState(client);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}
