import type { EngineClient } from "../../engine";

/** Identifies a root-key sign-in whose initial device enrollment failed transiently. */
export interface DeferredEnrollmentTarget {
  readonly apiOrigin: string;
  readonly serverHeadHash: string | null;
  readonly serverHeadVersion: number | null;
  readonly signingFingerprint: string;
  readonly userId: string;
}

type DeferredEnrollmentListener = (
  target: DeferredEnrollmentTarget | null,
) => void;

const pendingByClient = new WeakMap<EngineClient, DeferredEnrollmentTarget>();
const listenersByClient = new WeakMap<
  EngineClient,
  Set<DeferredEnrollmentListener>
>();
const enrollmentChainByClient = new WeakMap<EngineClient, Promise<void>>();

function notify(
  client: EngineClient,
  target: DeferredEnrollmentTarget | null,
): void {
  for (const listener of listenersByClient.get(client) ?? []) {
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
  const prev = enrollmentChainByClient.get(client) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  enrollmentChainByClient.set(client, settled);
  return next;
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
  pendingByClient.set(client, target);
  notify(client, target);
}

/** Clears a pending deferred enrollment once enrolled, removed, or permanently refused. */
export function clearDeferredEnrollmentNeeded(
  client: EngineClient,
  userId?: string | undefined,
): void {
  const existing = pendingByClient.get(client);
  if (!existing) return;
  if (userId !== undefined && existing.userId !== userId) return;
  pendingByClient.delete(client);
  notify(client, null);
}

/** Reads any pending deferred enrollment target recorded for `client`. */
export function readDeferredEnrollmentNeeded(
  client: EngineClient,
): DeferredEnrollmentTarget | null {
  return pendingByClient.get(client) ?? null;
}

/** Subscribes to deferred-enrollment updates on `client`. */
export function subscribeDeferredEnrollmentNeeded(
  client: EngineClient,
  listener: DeferredEnrollmentListener,
): () => void {
  const listeners = listenersByClient.get(client) ?? new Set();
  listenersByClient.set(client, listeners.add(listener));
  return () => {
    listeners.delete(listener);
  };
}
