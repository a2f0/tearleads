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

function notify(
  client: EngineClient,
  target: DeferredEnrollmentTarget | null,
): void {
  for (const listener of listenersByClient.get(client) ?? []) {
    listener(target);
  }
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
